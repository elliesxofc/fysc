# HEXZD FYSC - Open Source Project
This is a open-sourced project for HEXZD FYSC, this can be used for everyone to use it for their seasons in FYSC.

# How to run FYSC?
• Download the code: `git clone https://github.com/elliesxofc/fysc.git` (or the green **Code** button → **Download ZIP**, then extract it with WinRAR or 7Zip).

• Open the terminal in the `fysc` folder.

• Install the required node module files from *npm* using the command: `npm i`.

• Run `npm run live` to start FYSC **and** put it on the internet (needs cloudflared, see below), or `npm start` to run it only on your PC. The first start creates your own data and settings files (they are not part of the repo, see below).

• Open http://localhost:3333 — the port is 3333. To use another one, start it with the `PORT` environment variable (for example `PORT=5555 npm start`, or on Windows PowerShell `$env:PORT=5555; npm start`).

To update later, run `git pull` in the folder. Your data files are never overwritten by an update.

If you don't understand from how it works, I have a tutorial video for you.

**Link: it's not released yet**

# Admin panel and commands
• Open `admin_panel_secret.json` (made on the first start) and set a password: `{ "password": "something long" }`. You can also use the `FYSC_ADMIN_PASSWORD` environment variable. While it's empty, admin actions are refused.

• **http://localhost:3333/admin.html** — rename, set subs, set growth, reset, add channels, refresh the chart.

• **http://localhost:3333/commands.html** — the hub for every chat command: how many subs each one can give (chat and grinding website), its cooldown, its reply, on/off, and your own custom commands. Its Copy buttons give you the exact line to paste into Nightbot.

• `commands_to_read.txt` — all the default Nightbot commands plus a custom example.

# Nightbot commands
Every command sends the command type and your **command key**, never an amount:

```
$(user) $(urlfetch https://YOUR-SERVER/post/$(userid)/video/?key=YOUR-COMMAND-KEY)
```

• The amount comes from commands.html. Old commands that still end in a number (`/post/$(userid)/video/180000?key=...`) keep working, but the number is ignored.

• The command key is made for you on the first start, in `commandKey.json`. It stops other people from calling your commands directly. Keep it out of chat; if it leaks, change it there (or set `FYSC_COMMAND_KEY`), restart, and update your Nightbot commands.

• Nightbot can't reach `localhost`, so your server needs a public address — see **Going live** below.

# Going live (cloudflared)
Nightbot, and anyone watching your stream pages from another PC, can only reach your server through a public address. FYSC uses a free Cloudflare **quick tunnel** for that — no account or domain needed.

1. Install cloudflared once:
   • Windows: `winget install --id Cloudflare.cloudflared`
   • macOS: `brew install cloudflared`
   • Linux: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
2. Run `npm run live`. It starts the server and the tunnel and prints your address, like `https://something-random.trycloudflare.com`.
3. Open **commands.html** — it fills in the tunnel address by itself, so the Copy buttons give you the right Nightbot commands.

The address **changes every time the tunnel starts**. After a restart, copy your Nightbot commands again from commands.html. (Already running the server with `npm start`? `npm run tunnel` adds just the tunnel.) If you have your own domain, you can type it into commands.html instead.

# Your data files
These are made on the first start and are in `.gitignore`, so your season's data stays on your PC and never ends up on GitHub:

`fakecounts_data.json` (channels), `commands.json` (commands.html), `admin_panel_secret.json` (admin password), `commandKey.json` (Nightbot key), `channelAuth.json` (website logins), `Keys.json` (the key the counter pages use), `ytkeys.json` (your YouTube API keys, optional), and the other data files the server writes. Rolling backups of them go into `backups/`.

Back these up before you move to another PC.

# Optional settings
• `alertConfig.json` — `{ "discordWebhookUrl": "..." }` posts crash alerts to a Discord channel.

• `proxySecret.txt` / `UPSTREAM_SECRET` — only if you put a grind proxy in front of the website routes.

• Discord bot: set `DISCORD_BOT_TOKEN` (your bot's token) and `FYSC_SERVER_URL` (default `http://127.0.0.1:3333`), then `npm run bot`. Never put a token in a file you commit.

# [IMPORTANT] REQUIRED FILES NEEDED
• Node.js v18.2.0 or above

• Fonts: Roboto, Arimo, Gotham (or Montserrat)
