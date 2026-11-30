// alerts.js
// Posts crash / data-integrity alerts to a Discord channel webhook so a
// crash gets noticed right away instead of the bot just silently staying
// down. Configure the webhook URL in alertConfig.json -- treat that file
// like a secret, since anyone with the URL can post into your channel.
'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');

const ALERT_CONFIG_PATH = path.join(__dirname, 'alertConfig.json');

// Last URL read successfully. alertConfig.json lives on the same drive as
// everything else, so if that drive drops out (the exact case the save-failure
// alert is for) the file can't be read -- without this, the alert about the
// drive being gone would itself be skipped.
let lastKnownWebhookUrl = null;

function loadWebhookUrl() {
  try {
    const cfg = JSON.parse(fs.readFileSync(ALERT_CONFIG_PATH, 'utf8'));
    lastKnownWebhookUrl = cfg.discordWebhookUrl || null;
  } catch (err) {
    // keep lastKnownWebhookUrl
  }
  return lastKnownWebhookUrl;
}
loadWebhookUrl(); // cache it at startup, while the drive is known to be there

function sendDiscordAlert(title, details, color) {
  const webhookUrl = loadWebhookUrl();
  if (!webhookUrl) {
    console.error('[alerts] alertConfig.json has no discordWebhookUrl set -- skipping alert: ' + title);
    return Promise.resolve();
  }

  let urlObj;
  try {
    urlObj = new URL(webhookUrl);
  } catch (err) {
    console.error('[alerts] discordWebhookUrl in alertConfig.json is not a valid URL -- skipping alert');
    return Promise.resolve();
  }

  const payload = JSON.stringify({
    embeds: [{
      title: String(title).slice(0, 250),
      description: '```' + String(details).slice(0, 3800) + '```',
      color: color || 15158332, // defaults to red, so existing crash-alert callers are unaffected
      timestamp: new Date().toISOString()
    }]
  });

  return new Promise((resolve) => {
    const req = https.request({
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      res.resume(); // drain the response, we don't need the body
      res.on('end', resolve);
    });
    req.on('error', (err) => {
      console.error('[alerts] Failed to send Discord alert:', err.message);
      resolve();
    });
    req.write(payload);
    req.end();
  });
}

module.exports = { sendDiscordAlert };
