// server.js
// where your node app starts
var googleVersion = "1.20221011.02.00";
var googlePageLabel = "youtube.studio.web_20221011_02_RC00";
global.isRefreshing = false;
// we've started you off with Express (https://expressjs.com/)
// but feel free to use whatever libraries or frameworks you'd like through `package.json`.
var ytApiCookie = process.env.YT_COOKIE || "";
var ttApiCookie = process.env.TT_COOKIE || "";
var ttEndUrl = process.env.TT_END_URL || "";
var igApiCookie = process.env.IG_COOKIE || '';
const jwt = require('jsonwebtoken')
const fastify = require('fastify')({ logger: true });
const express = require("express");
const app = express();
var convnetjs = require("convnetjs");
var Data = {};
var path = require('path');
var CVData = {};
var TikTokData = {};
var HistoryData = {};
var PromoData = {};
var Recommendations = [];
var ItemData = {};
var IDData = {};

// ---------------------------------------------------------------------------
// First run: create the data files the server needs, so a fresh copy of the
// repo starts without anyone's channels, keys or passwords in it.
// These files are in .gitignore -- they hold YOUR season's data.
// ---------------------------------------------------------------------------
var fs = require('fs');
(function createMissingDataFiles() {
  var starters = {
    'fakecounts_data.json': {},
    'Keys.json': [{
      // the key the counter pages in views/ use (akey=fysc-local-key&skey=fysc-local-secret)
      fromSiteDomain: 'localhost', apiKey: 'fysc-local-key', secretKey: 'fysc-local-secret',
      disabled: false, definedQuotaLimit: 1e15, hasGoneOverQuotaLimit: false, day: -9999,
      useOnlyForItsProperty: false, quotaLimitCounter: 0
    }],
    'ytkeys.json': [],
    'verifyKeys.json': [],
    'adminConfig.json': { adminPassword: '' }
  };
  Object.keys(starters).forEach(function (name) {
    var file = __dirname + '/' + name;
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(starters[name], null, 2));
      console.log('[setup] created ' + name);
    }
  });
})();

// ---------------------------------------------------------------------------
// Admin password (admin.html, commands.html and the admin API routes).
// Set it in adminConfig.json  { "adminPassword": "something long" }
// or with the environment variable FYSC_ADMIN_PASSWORD.
// While it's empty, every admin action is refused.
// ---------------------------------------------------------------------------
function getAdminPassword() {
  if (process.env.FYSC_ADMIN_PASSWORD) return String(process.env.FYSC_ADMIN_PASSWORD);
  try { return String(JSON.parse(fs.readFileSync(__dirname + '/adminConfig.json', 'utf8')).adminPassword || ''); }
  catch (e) { return ''; }
}
function isAdmin(req) {
  var wanted = getAdminPassword();
  if (!wanted) return false;
  var given = (req.headers && req.headers['x-admin-password']) || (req.body && req.body.secretCode) || '';
  return String(given) === wanted;
}
if (!getAdminPassword()) console.log('[setup] no admin password yet -- set "adminPassword" in adminConfig.json to use admin.html and commands.html');

var FCData = require('./fakecounts_data.json');
var Keys = require('./Keys.json');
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
                console.log("hyping: " + dat.cid);
            }
            algorithms[key].reward(0, Math.round(dat.likesPred));
            algorithms[key].reward(1, Math.round(dat.dislikesPred));
        });
        //}
    }
    console.log(reccTop10);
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

app.use(express.static(htmlPath));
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
	const TikTokScraper = require('tiktok-scraper');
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
app.set("json spaces", 2);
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
  var limdu = require('limdu');

  var spamClassifier1 = new limdu.classifiers.NeuralNetwork();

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
    return spamClassifier1.classify([ourdata]);
}
global.tokenSecret = makeid(100) 
global.verifyAuth = (req, res, next) => {
	next();
}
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
var YtKeys = require("./ytkeys.json");


var APIkeys = require("./ytkeys.json");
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
  console.log(key);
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

  //let data1 = JSON.stringify(Keys);
  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("ytkeys.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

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

function savefcdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("fakecounts_data.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function savehistorydata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("history_data.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function saveidsdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("userids.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function savedata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("data.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function savepromodata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("data_promotions.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function saveatuneddata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("config.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function savettdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("data_tiktok.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function savedsdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("ds.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function savekeysdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("Keys.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function saveverifykeysdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("verifyKeys.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

    console.log("JSON file has been saved.");
  });
}
function saverobloxdata(jsonObj) {
  "use strict";

  var jsonContent = JSON.stringify(jsonObj);
  console.log(jsonContent);
  var fs = require("fs");
  fs.writeFile("roblox-items-data.json", jsonContent, "utf8", function(err) {
    if (err) {
      console.log("An error occured while writing JSON Object to File.");
      return console.log(err);
    }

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
  if(!Keys[aKeyIndex] && !Keys[sKeyIndex]) {
	return res.json({error:true}); 
  }
  if(aKeyIndex == -1 && sKeyIndex == -1) {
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
			if(typeof text !== "object") {
				return;
			}

      if (err) {
        console.log(err);
        return response.json({ errorSon: "yes daddy", msg: err });
      }
      return response.json(text);
    }
  );
  }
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
			if(typeof text !== "object") {
				return;
			}

      if (err) {
        console.log(err);
        return response.json({ errorSon: "yes daddy", msg: err });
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
  if(!Keys[aKeyIndex] && !Keys[sKeyIndex]) {
	return res.json(Details);
  }
  if(aKeyIndex == -1 && sKeyIndex == -1) {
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
					"100": TikTokData[req.query.q.toLowerCase()].subGains.slice((TikTokData[req.query.q.toLowerCase()].subGains.length-100)),
					"60": TikTokData[req.query.q.toLowerCase()].subGains.slice((TikTokData[req.query.q.toLowerCase()].subGains.length-60)),
					"30": TikTokData[req.query.q.toLowerCase()].subGains.slice((TikTokData[req.query.q.toLowerCase()].subGains.length-30)),
					"13": TikTokData[req.query.q.toLowerCase()].subGains.slice((TikTokData[req.query.q.toLowerCase()].subGains.length-13)),
				},
				subGainsInNumbers: {
					"100": calculate(TikTokData[req.query.q].subGains.slice((TikTokData[req.query.q].subGains.length-100)), 100).toString(),
					"60": calculate(TikTokData[req.query.q].subGains.slice((TikTokData[req.query.q].subGains.length-60)), 60).toString(),
					"30": calculate(TikTokData[req.query.q].subGains.slice((TikTokData[req.query.q].subGains.length-30)), 30).toString(),
					"28": calculate(TikTokData[req.query.q].subGains.slice((TikTokData[req.query.q].subGains.length-28)), 28).toString(),
					"13": calculate(TikTokData[req.query.q].subGains.slice((TikTokData[req.query.q].subGains.length-13)), 13).toString()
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
					"100": Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-100)),
					"60": Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-60)),
					"30": Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-30)),
					"13": Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-13)),
				},
				subGainsInNumbers: {
					"100": calculate(Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-100)), 100).toString(),
					"60": calculate(Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-60)), 60).toString(),
					"30": calculate(Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-30)), 30).toString(),
					"28": calculate(Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-28)), 28).toString(),
					"13": calculate(Data[req.query.q].subGains.slice((Data[req.query.q].subGains.length-13)), 13).toString()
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
		    "x-csrftoken": "gm2Z5JKaIVGTaoyZAfETP3rlpwulIVIq",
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
app.get("/top50_tiktok_hexzd/live", function(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var temp1 = TikTokData;
  var temp = [];
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
var ip = req.headers['x-forwarded-for'] ||
     req.socket.remoteAddress ||
     null;

  if(!Keys[aKeyIndex] && !Keys[sKeyIndex]) {
	return res.json({error:true}); 
  }
  if(aKeyIndex == -1 && sKeyIndex == -1) {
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
  for (var [a, e] of Object.entries(temp1)) {
   //if(req.params.cid.length == 24) {
   temp.push({cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.apiSubCount, cname: e.ttName, cimage: e.ttimage});
   //}
  }
  temp.sort(
    (a, b) =>
      Math.round(b.subscriberCountRealAPI) -
      Math.round(a.subscriberCountRealAPI)
  );
  //temp.sort(function (a, b) { return 0.5 — Math.random() })
  return res.json(temp); 
  }
});
app.get("/top50_youtube_hexzd/live", function(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  var temp1 = FCData;
  var temp = [];
  var aKeyIndex = Keys.findIndex(key=>key.apiKey==req.query.akey);
  var sKeyIndex = Keys.findIndex(key=>key.secretKey==req.query.skey);
var ip = req.headers['x-forwarded-for'] ||
     req.socket.remoteAddress ||
     null;
  if(!Keys[aKeyIndex] && !Keys[sKeyIndex]) {
	return res.json({error:true}); 
  }
  if(aKeyIndex == -1 && sKeyIndex == -1) {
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
  for (var [a, e] of Object.entries(temp1)) {
    if(e && e.cid && e.cid.length == 24 && e.renamedTo) {
        temp.push({ cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.subscriberCountRealEst, cname: e.renamedTo, cimage: e.cimage});
    } else {
	temp.push({ cid: e.cid, subscriberCountRealEst: e.subscriberCountRealEst, subscriberCountRealAPI: e.subscriberCountRealEst, cname: e.cname, cimage: e.cimage});
    }
  }
  temp.sort(
    (a, b) =>
      Math.round(b.subscriberCountRealEst) -
      Math.round(a.subscriberCountRealEst)
  );
  //temp.sort(function (a, b) { return 0.5 — Math.random() })
  return res.json(temp);

  }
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
			if(typeof text !== "object") {
				return;
			}

      if (err) {
        console.log(err);
        return response.json({ errorSon: "yes daddy", msg: err });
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
    if (Date.now() >= u.durationMax) {
        u.subscriberCountTemp += random(0, estGain);
        u.estSubGain = u.estSubGain/1.000067;
        u.expiresNowMax = false;
    }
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
  if(isAdmin(u)){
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

app.post('/verification/youtube/verifyChannel', function (u, res) {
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
app.post('/verification/youtube/unVerifyChannel', function (u, res) {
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
/*
ytch.getChannelInfo(channelId, channelIdType).then((response) => {
   console.log(response)
}).catch((err) => {
   console.log(err)
})
*/
app.post('/registerNewKey', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(isAdmin(u)){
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
  if(isAdmin(u) && u.query.howMuch != undefined){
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
  //if(isAdmin(u)){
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
    	return res.json({msg:"OK.",yourAPIKeyData:Keys[Keys.length-1]});
    } else {
	return res.send("???");
    }
  /*} else {

    return res.send('wtf');

  }*/
})
app.post('/channel/postAudit', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdmin(u)){
    if(FCData[u.body.cid]) {
      if(u.body.confirmed == "set") {
        FCData[u.body.cid].subscriberCountTemp = parseInt(u.body.howMuch);
      }
    }
    return res.json({msg:"OK.", result: FCData[u.body.cid].subscriberCountTemp});

  } else {

    return res.send('wtf');

  }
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
  if(isAdmin(u)){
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
  if(isAdmin(u)){
    Data[u.body.cid].slogan = u.body.slogan;
    return res.json({msg:"OK.", result: Data[u.body.cid].slogan});
  } else {

    return res.send('wtf');

  }
})

app.post('/est/youtube/postEmoji', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdmin(u)){
    Data[u.body.cid].customEmojiImg = u.body.customEmojiImg;
    return res.json({msg:"OK.", result: Data[u.body.cid].customEmojiImg});
  } else {

    return res.send('wtf');

  }
})


app.post('/est/youtube/postAudit', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdmin(u)){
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
  if(isAdmin(u)){
    if(!Data[u.body.cid]) {
      Data[u.body.cid] = {"cid":u.body.cid,"_ViewCount":0,"isNew":false,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3};
    }
    return res.json({msg:"OK.", result: Data[u.body.cid]});

  } else {

    return res.send('wtf');

  }
})
app.get('/postNewChannel/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(!FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid] = {"cid":u.params.cid,"isRecent":true,cimage:'https://static.vecteezy.com/system/resources/thumbnails/009/292/244/small/default-avatar-icon-of-social-media-user-vector.jpg',cname:'A New Channel!',"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":0,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration": -1,"estSubGain":0, "estSubGainMin": 0, "expires": m.getTime()};
    //}
    return res.send('Your channel is successfully added to the system.');

  } else {

    return res.send('You were already added...');

  }
})

app.get('/rename/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].renamedTo = u.query.to||"";
    //}
    return res.send('Your channel is renamed successfully.');

  }
})


app.get('/removeChannel/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].subscriberCountTemp = 0;
    FCData[u.params.cid].estSubGain = 0;
    //}
    return res.send('channel reset done.');

  } else {

    return res.send('...');

  }
})
app.get('/postNewVideo/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 120500);

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('posted a new video!');
    } else {

        return res.send('You are not in the system yet...');

    }
  }

)
app.get('/postNewViral/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 900000);

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('just went viral!');
    } else {

        return res.send('You are not in the system yet...');

    }
})

app.get('/postNewsponsor/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 140000);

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
// ---------------------------------------------------------------------------
// Chat commands (Nightbot)  --  set up in views/commands.html
//
// Every "post" command is one entry: the type in the URL, the most subs it can
// give (each use adds a random amount from 0 up to that), the reply, and on/off.
// Nightbot only sends the type, never the amount:
//     $(urlfetch https://YOUR-SERVER/post/$(userid)/video/)
// Old commands that still end in a number (/post/$(userid)/video/180000) keep
// working, but the number is ignored -- the amount always comes from here, so
// nobody can change it by editing the URL.
//
// The list is saved in commands.json (created on first run). The defaults
// below are the original FYSC commands; you can change them, turn them off, or
// add your own custom ones in commands.html.
// ---------------------------------------------------------------------------
var COMMANDS_FILE = __dirname + '/commands.json';
var DEFAULT_COMMANDS = [
  { chat: '!video',    type: 'video',          gain: 180000, reply: 'posted: video' },
  { chat: '!short',    type: 'short',          gain: 200000, reply: 'posted: short' },
  { chat: '!viral',    type: 'viral video',    gain: 200000, reply: 'posted: viral video' },
  { chat: '!trending', type: 'trending video', gain: 190000, reply: 'posted: trending video' },
  { chat: '!news',     type: 'news video',     gain: 200000, reply: 'posted: news video' },
  { chat: '!sponsor',  type: 'sponsor video',  gain: 190000, reply: 'posted: sponsor video' },
  { chat: '!song',     type: 'banger song',    gain: 197000, reply: 'posted: banger song' },
  { chat: '!meme',     type: 'meme',           gain: 210000, reply: 'posted: meme' },
  { chat: '!post',     type: 'community post', gain: 120000, reply: 'posted: community post' },
  { chat: '!album',    type: 'album',          gain: 115000, reply: 'posted: album' },
  { chat: '!podcast',  type: 'podcast',        gain: 67890,  reply: 'posted: podcast' },
  { chat: '!flex',     type: 'flex',           gain: 45678,  reply: 'posted: flex' },
  { chat: '!collab',   type: 'collab',         gain: 98765,  reply: 'posted: collab' },
  { chat: '!ad',       type: 'ad',             gain: 34567,  reply: 'posted: ad' },
  { chat: '!live',     type: 'live',           gain: 100500, reply: 'posted a new live!' },
  // these had their own routes before (same amounts and replies as then)
  { chat: '!commentary', type: 'news',      gain: 140500, reply: 'posted a new commentary video!' },
  { chat: '!trend',      type: 'trending',  gain: 160500, reply: 'just got in trending!' },
  { chat: '!christmas',  type: 'christmas', gain: 120500, reply: 'just posted a christmas song!' },
  { chat: '!santa',      type: 'santa',     gain: 220500, reply: 'just got subbotted by santa ho ho ho!' }
].map(function (c) { c.enabled = true; c.builtin = true; return c; });

var MAX_COMMANDS = 200, MAX_GAIN = 1e12;
var TYPE_RE = /^[a-z0-9][a-z0-9 _-]{0,39}$/, CHAT_RE = /^![a-z0-9_-]{1,30}$/;

// Checks one entry from commands.html; returns a clean copy or an error text.
function cleanCommand(c, i) {
  if (!c || typeof c !== 'object') return 'entry ' + (i + 1) + ' is empty';
  var type = String(c.type || '').trim().toLowerCase();
  var chat = String(c.chat || '').trim().toLowerCase();
  if (chat && chat[0] !== '!') chat = '!' + chat;
  var gain = Number(c.gain);
  var reply = String(c.reply == null ? '' : c.reply).trim();
  if (!TYPE_RE.test(type)) return 'type "' + type + '": use 1-40 letters, numbers, spaces, - or _';
  if (chat && !CHAT_RE.test(chat)) return 'chat command "' + chat + '": use ! and 1-30 letters, numbers, - or _';
  if (!Number.isFinite(gain) || gain < 0 || gain > MAX_GAIN || Math.floor(gain) !== gain) return 'type "' + type + '": the max gain must be a whole number from 0 to 1,000,000,000,000';
  if (reply.length > 200) return 'type "' + type + '": the reply is longer than 200 characters';
  return { chat: chat, type: type, gain: gain, reply: reply || 'posted: {type}', enabled: c.enabled !== false, builtin: DEFAULT_COMMANDS.some(function (d) { return d.type === type; }) };
}

function loadCommands() {
  try {
    var list = JSON.parse(fs.readFileSync(COMMANDS_FILE, 'utf8'));
    if (Array.isArray(list)) return list.map(cleanCommand).filter(function (c) { return typeof c === 'object'; });
  } catch (e) {
    if (fs.existsSync(COMMANDS_FILE)) console.log('[commands] commands.json could not be read (' + e.message + ') -- using the defaults until it is saved again');
  }
  return DEFAULT_COMMANDS.map(function (c) { return Object.assign({}, c); });
}
function saveCommands(list) {
  var tmp = COMMANDS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, COMMANDS_FILE);
}
global.Commands = loadCommands();
if (!fs.existsSync(COMMANDS_FILE)) saveCommands(Commands);

function findCommand(type) {
  type = String(type || '').trim().toLowerCase();
  for (var i = 0; i < Commands.length; i++) if (Commands[i].type === type) return Commands[i];
  return null;
}

// The list for commands.html (also handy for checking your setup).
app.get('/api/commands', function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ commands: Commands, defaults: DEFAULT_COMMANDS });
});

// Save the whole list from commands.html. Needs the admin password.
app.post('/api/commands', bodyParser.json({ limit: '200kb' }), function (req, res) {
  if (!isAdmin(req)) return res.status(401).json({ error: getAdminPassword() ? 'Wrong admin password.' : 'Set an admin password in adminConfig.json first.' });
  var list = req.body && req.body.commands;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'No command list was sent.' });
  if (list.length > MAX_COMMANDS) return res.status(400).json({ error: 'At most ' + MAX_COMMANDS + ' commands.' });
  var clean = [], seenType = {}, seenChat = {};
  for (var i = 0; i < list.length; i++) {
    var c = cleanCommand(list[i], i);
    if (typeof c === 'string') return res.status(400).json({ error: c });
    if (seenType[c.type]) return res.status(400).json({ error: 'The type "' + c.type + '" is used twice.' });
    if (c.chat && seenChat[c.chat]) return res.status(400).json({ error: 'The chat command "' + c.chat + '" is used twice.' });
    seenType[c.type] = true; if (c.chat) seenChat[c.chat] = true;
    clean.push(c);
  }
  Commands = clean;
  saveCommands(Commands);
  console.log('[commands] saved ' + Commands.length + ' commands from commands.html');
  res.json({ ok: true, commands: Commands });
});

// Nightbot:  /post/<channel id>/<type>/   (a number after the type is ignored)
function runPostCommand(u, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  var channel = FCData[u.params.cid];
  if (!channel) return res.send('You are not in the system yet...');
  var cmd = findCommand(u.params.type);
  if (!cmd) return res.send('"' + String(u.params.type).slice(0, 40) + '" is not a command here yet.');
  if (!cmd.enabled) return res.send('that command is turned off right now.');
  var gained = random(0, cmd.gain);
  channel.estSubGain += gained;
  channel.expiresNowMax = false;
  return res.send(cmd.reply.split('{type}').join(cmd.type).split('{gain}').join(gained.toLocaleString('en-US')));
}
app.get('/post/:cid/:type', runPostCommand);
app.get('/post/:cid/:type/:gain', runPostCommand);

app.get('/postNewShort/:cid', function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  //if(u.body.secretCode == (Date.now()).toString().substring(0,7)){
    if(FCData[u.params.cid]) {
    var getAndAddFromCurrMonth = new Date().getMonth()+1;
    var m = new Date();
    m.setMonth(getAndAddFromCurrMonth);

    FCData[u.params.cid].estSubGain += random(0, 162000);

    FCData[u.params.cid].expiresNowMax = false;
    return res.send('posted a new short!');
    } else {

        return res.send('You are not in the system yet...');

    }
})

app.get('/insaneboost/:cid', function (u, res) {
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


app.post('/api/public/fakecounts/postSubGain', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isAdmin(u)) return res.status(401).send('Wrong admin password.');
    if(FCData[u.body.cid]) {
      if(u.body.setGain != "auto") {
        FCData[u.body.cid].estSubGain = parseInt(u.body.subGain);
        //FCData[u.body.cid].estSubGainMin = parseInt(u.body.subGainMin);
        FCData[u.body.cid].expiresNow = false;
      }
    }
    return res.json({msg:"OK.", result: FCData[u.body.cid].estSubGain});

  /*} else {

    return res.send('wtf');

  }*/
})
app.post('/est/tiktok/postNewChannel', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdmin(u)){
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
  if(isAdmin(u)){
    if(!ItemData[u.body.assetId]) {
      ItemData[u.body.assetId] = {"cid":u.body.assetId,"_ViewCount":0,"apiSubCount":0,"subscriberCountTemp":5,"oldAPISubCount":0,"estViewGain":0,"subscriberCount":0,"_duration":3,"estSubGain":0,"cimage":u.body.aimage, "lastPublished":new Date(u.body.assetTime).getTime()};
    }
    return res.json({msg:"OK.", result: ItemData[u.body.assetId]});

  } else {

    return res.send('wtf');

  }
})
app.get('/refresh', (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  isRefreshing = true;
  return res.send("A new refresh has been scheduled. This may take a moment!"); 
});
app.get('/checkForRefresh', (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  var oneTime = isRefreshing;
  isRefreshing = false;
  return res.json({isRefreshing: oneTime}); 
});

app.post('/est/tiktok/postSubGain', urlencodedParser, function (u, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if(isAdmin(u)){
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
  if(isAdmin(u)){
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
  if(isAdmin(u)){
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
  tokenSecret = makeid(172);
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

function UpdateDaemonYT() {

    Hour = new Date().getUTCHours();
    for (const [key, e] of Object.entries(FCData)) {
        if(1) {
        e.subGainsPerDay = [];
        e.cbannerimg = "https://www.banner.yt/" + e.cid;
        var url =
    "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=" +
    e.cid + '&key=' + getKey();
	//var url = "https://yt.lemnoslife.com/noKey/videos?part=snippet,statistics&id="+e.cid+"";

        request(
            {
                method: "GET",
                url: url,
                json: true,
                headers: {}
            },
            function (err, response, text) {
			if(typeof text !== "object") {
				return;
			}
			//text = JSON.parse(text);
			//console.log(text);
                if (err) {
                    return;
                }
                if (!text) { return; }
                if (text == undefined) { return; }
                var a = text;
                if (!a) { return; }
                //{"kind":"youtube#channelListResponse","etag":"hbNxwr_hg4xnQzIvhkcFiZ07o_s","pageInfo":{"totalResults":1,"resultsPerPage":5},"items":[{"kind":"youtube#channel","etag":"df1DUU5mSCi9wdWgSa-LN1N2RNk","id":"UCCdt4pTBgxFT57cMliXAjyg","snippet":{"title":"HEXZD and NeverLand","description":"what is a description","customUrl":"hexzdandneverland","publishedAt":"2018-04-07T22:05:05Z","thumbnails":{"default":{"url":"https://yt3.ggpht.com/ytc/AAUvwnjeyNuALGoc_oHhCETHKXFeFTwUUC_ykdrlEY8t=s88-c-k-c0x00ffffff-no-rj","width":88,"height":88},"medium":{"url":"https://yt3.ggpht.com/ytc/AAUvwnjeyNuALGoc_oHhCETHKXFeFTwUUC_ykdrlEY8t=s240-c-k-c0x00ffffff-no-rj","width":240,"height":240},"high":{"url":"https://yt3.ggpht.com/ytc/AAUvwnjeyNuALGoc_oHhCETHKXFeFTwUUC_ykdrlEY8t=s800-c-k-c0x00ffffff-no-rj","width":800,"height":800}},"localized":{"title":"HEXZD and NeverLand","description":"what is a description"},"country":"US"},"statistics":{"viewCount":"18","subscriberCount":"1050","hiddenSubscriberCount":false,"videoCount":"1"}}]}
                if (a.items != undefined && a.items[0].snippet != undefined && a.items.length >= 0) {
                    //e.cbannerimg = a.items[0].snippet.pictures.highQualityBanner;
                    e.cimage = a.items[0].snippet.thumbnails.high.url || "";
                    e.cname = a.items[0].snippet.title || "";
                    e.cUrl = a.items[0].snippet.customUrl || "";
                    //e.isRecent = undefined;
                }
                if (a.items == undefined) {
                    return;
                }
                //e.cimage = a.items[0].snippet.
                //var a1 = parseInt(getEstSubGain(e.oldAPISubCount, a.items[0].statistics.subscriberCount, Date.now(), e.lastTime));
                /*if(e.gainDay != day) {
                  e.gainDates.push((e.apiSubCount-e.oldAPISubCount)/100);
                  e.oldAPISubCount = a.items[0].statistics.subscriberCount;
                  e.gainDay = day;
                }
                if(e.gainDates.length > 30) {
                  e.gainDates.splice(0);
                }*/
                if (anomalies[e.cid] == undefined) {

                    anomalies[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
                    //anomaliesInc[e.cid] = new AnomalyDetection({confidenceInterval:3.4, trendingFactor: Math.round((parseInt(e.estSubGain)/8640)*4)});
                }
                if (anomalies2[e.cid] == undefined) {

                    anomalies2[e.cid] = new AnomalyDetection({ confidenceInterval: 4.6, trendingFactor: 43 });
                    //anomaliesInc[e.cid] = new AnomalyDetection({confidenceInterval:3.4, trendingFactor: Math.round((parseInt(e.estSubGain)/8640)*4)});
                }
                if (anomaliesInc[e.cid] == undefined) {

                    anomaliesInc[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
                    //anomaliesInc[e.cid] = new AnomalyDetection({confidenceInterval:3.4, trendingFactor: Math.round((parseInt(e.estSubGain)/8640)*4)});
                }
                if (e.viewCount == undefined) {
                    e.viewCount = 0;
                    e.gainedViews = 0;
                }
                if (e.viewCount != parseInt(a.items[0].statistics.viewCount)) {
                    e.gainedViews = (parseInt(a.items[0].statistics.viewCount) - parseInt(e.viewCount));
                    if (!e.viewCountsGains) {
                        e.viewCountsGains = [];
                    }
                    if (e.viewCountsGains) {
                        e.viewCountsGains.push(Math.abs(e.gainedViews));
                    }
                    if (e.viewCountsGains.length >= 100) {
                        e.viewCountsGains.shift();
                    }
                    e.viewCount = parseInt(a.items[0].statistics.viewCount);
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
                if (e.apiSubCount != parseInt(a.items[0].statistics.subscriberCount)) {
                    e.estSubGaintimeMin = 0;
                    e.estSubGaintimeMax = 0;
                    //var g = ((e.apiSubCount - a.items[0].statistics.subscriberCount) / ((e.lastTime/1000) - (Date.now()/1000)));  
                    //var s = (a.items[0].statistics.subscriberCount - e.apiSubCount / (e.lastTime/1000) - (Date.now()/1000));
                    //e.estSubGain = Math.floor((((g/60/60))*28)*100);                    
			    e.auditCount = 0;
                    e.ml1 = [];
                    anomalies2[e.cid] = new AnomalyDetection({ confidenceInterval: 4.6, trendingFactor: 43 });
                    anomalies[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
                    anomaliesInc[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
                   //e.subscriberCountTemp = 0;
                    e.lastTime = Date.now();
                    e.lastTime1 = Date.now();
                    //e._duration = 0;
                    //e.estSubGain = parseInt(getEstSubGain(a.items[0].statistics.subscriberCount, e.apiSubCount, Date.now(), e.lastTime));
                    //e.oldAPISubCount = parseInt(a.items[0].statistics.subscriberCount);
                    //e.apiSubCount = parseInt(a.items[0].statistics.subscriberCount);
                    anomalies2[e.cid] = new AnomalyDetection({ confidenceInterval: 4.6, trendingFactor: 43 });
                    anomalies[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
                    anomaliesInc[e.cid] = new AnomalyDetection({ confidenceInterval: 4, trendingFactor: random(55, 100) });
                    e.expiresNow = false;
                    e.expiresNow = false;
                    e.expiresNow = false;
                    e.boostMax = (e.estSubGain / 8640);
                    e.boostMin = (e.estSubGainMin / 8640);
                    console.log("new milestone for cid: ", e.cid, parseInt(a.items[0].statistics.subscriberCount))
                    e.ml = undefined;
                    //startCalcAvgSubs(e, 0, true);
                    e.ml1 = [];
                    e.retBack = [];
                    e.slowDownTimer = 0;
                    //e.subGainsPerDay.push({currentAPICount: Math.round(e.subscriberCountRealEst), gain: Math.round((e.subscriberCountRealEst-e.subGainsPerDay[e.subGainsPerDay.length-1].currentAPICount)), timeNS: Date.now()});
                    //e.subGains.push((e.apiSubCount - e.oldAPISubCount));
                    //e.subGainsv2.push(e.apiSubCount);
                    if (!anomalies["youtube"]) return;
                    if (anomalies["youtube"][e.cid]) {
                        anomalies["youtube"][e.cid] = {
                            max: new AnomalyDetection({ confidenceInterval: 3, trendingFactor: 55 }),
                            min: new AnomalyDetection({ confidenceInterval: 4, trendingFactor: 55 }),
                            subCountAuditDown: new AnomalyDetection({ confidenceInterval: 4, trendingFactor: 55 }),
                            subCountAuditUp: new AnomalyDetection({ confidenceInterval: 6, trendingFactor: 55 })
                        };
                    }
                };
                var isNewlySet = false;
                var day = new Date().getDay();
                if (e.verified == undefined) {
                    e.verified = false;
                }
                //var tempSeries = {};
                //e.viewCount = parseInt(a.items[0].statistics.viewCount);
                //e.estSubGain = Math.round((e.apiSubCount / (calculate(e.subGains, 30) / parseInt(e.viewCountEst))));
                e.now = Date.now();
                var subscriberCount = e.apiSubCount;
                var totalViewCount = ((e.viewCount + ((Date.now() / 1000) - (e.lastTime / 1000))));
                var scoring = parseInt((totalViewCount / subscriberCount));
                var amt = Math.round((e.viewCount) / 864000);
                var total = parseInt(amt);
                //	e.subscriberCountTemp = total;
                //if(firstRun == false) {
                //	e.subscriberCountTemp = parseInt(total.toString().substring(3));
                //}
                //savedata(Data);
                console.log(text)
            });
        if (e.socialMedias == undefined) {
            e.socialMedias = [];
        }
        if (e.Bio == undefined) {
            e.Bio = "";
        }
        if (e.discordServers == undefined) {
            e.discordServers = [];
        }
        //e.gainSpeed = Math.round(calculate(e.subGains, 30));
        //e.estSubGain = parseInt(calculate(e.subGains, 60));
        //console.log(text)
        //e.subscriberCountTemp = e.subscriberCountSuggested;
        // _hourToAudit = Hour;
	}
    }
    //dates = new Date().getDay();
    firstRun = true;
    _hourToAudit = Hour;
    //  console.log(DataSet);
    //savedata(Data);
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
  var cookies = 'customLanguage=EN; _gcl_au=1.1.1649426420.1632715116; cookie_utm_source=null; _ga=GA1.2.105079768.1632715116; _gid=GA1.2.1583736500.1632715116; _gat_gtag_UA_116275628_1=1; sajssdk_2015_cross_new_user=1; sensorsdata2015jssdkcross={"distinct_id":"17c25678ebda8f-0d8c3e0decfdfb-a7d173c-1250110-17c25678ebeaaf","first_id":"","props":{"$latest_traffic_source_type":"直接流量","$latest_search_keyword":"未取到值_直接打开","$latest_referrer":""},"$device_id":"17c25678ebda8f-0d8c3e0decfdfb-a7d173c-1250110-17c25678ebeaaf"}; cookiePrivacy=true; _fbp=fb.1.1632715116402.20719771; Hm_lvt_f3e03938f6b7a8b3a66b7bb07bfdd11b=1632715117; pcChannelDetail=UCk81fwKgCBph-IYS9D71noA; Hm_lpvt_f3e03938f6b7a8b3a66b7bb07bfdd11b=1632715123';
  for (const [key, e] of Object.entries(TikTokData)) {
    //var e = value;
    //console.log(e);
    console.log(url);
    if(!e.userId) return;
    var url = 'https://www.noxinfluencer.com/ws/mobile/tiktok/trend/'+e.userId +'?type=increase&dimension=sub&interval=daily&window=100';
    console.log(url);
    const Humanoid = require("humanoid-js");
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
    const Humanoid = require("humanoid-js");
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

  app.get('/ping', (req, res) => {
    const startTime = Date.now();
  
    // Simulating processing time with a delay
    setTimeout(() => {
      const endTime = Date.now();
      const pingTime = endTime - startTime;
      res.json({ ping: pingTime });
    }, 100); // Adjust delay time as needed
  });
  
  // Serve the HTML file from the 'views' directory
  app.get('/checkping.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'checkping.html'));
  });
  
fastify.register(require('fastify-express'))
  .after(() => {fastify.use(app)})
fastify.listen(process.env.PORT || 3333, "0.0.0.0", () => {
  console.log("FYSC is running on http://localhost:" + (process.env.PORT || 3333));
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
  console.log("Your app is listening on port "+(process.env.PORT || 8080));


});
