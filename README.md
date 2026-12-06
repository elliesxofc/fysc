# HEXZD FYSC - Open Source Project
This is a open-sourced project for HEXZD FYSC, this can be used for everyone to use it for their seasons in FYSC.

# How to run FYSC?
• Download the newest release: **https://github.com/elliesxofc/fysc/releases/latest** → **Source code (zip)** under Assets, then extract it with WinRAR or 7Zip.

• **Windows: double-click `setup.bat`** in the extracted folder. It gets everything by itself — Node.js (if you don't have it), the node modules and cloudflared — into a `runtime` folder next to it, so there is nothing to install by hand and no admin rights are needed. Then it can start FYSC for you. (Delete the `runtime` folder to remove what it downloaded.) (Other systems: open a terminal in the folder and run `npm run setup`, or just `npm i`.) You don't need Python or Visual Studio — the two old TikTok packages that need them are optional, and FYSC runs fine without them.

• Later starts on Windows: double-click **`start.bat`** (starts FYSC and puts it on the internet). On other systems, or if you like terminals: run `npm run live` to start FYSC **and** put it on the internet (needs cloudflared, see below), or `npm start` to run it only on your PC. The first start creates your own data and settings files (they are not part of the repo, see below).

• Open http://localhost:3333 — the port is 3333. To use another one, start it with the `PORT` environment variable (for example `PORT=5555 npm start`, or on Windows PowerShell `$env:PORT=5555; npm start`).

If you don't understand from how it works, I have a tutorial video for you.

**Link: https://youtu.be/1Gc7SN0rg0o**

# Admin panel and commands
• Open `admin_panel_secret.json` (made on the first start) and set a password: `{ "password": "something long" }`. You can also use the `FYSC_ADMIN_PASSWORD` environment variable. While it's empty, admin actions are refused.

• **http://localhost:3333/admin.html** — rename, set subs, set growth, reset, add channels, refresh the chart, and the **Scene settings** (see below).

• **http://localhost:3333/commands.html** — the hub for every chat command: how many subs each one can give (chat and grinding website), its cooldown, its reply, on/off, and your own custom commands. Its Copy buttons give you the exact line to paste into Nightbot.

• `commands_to_read.txt` — all the default Nightbot commands plus a custom example.

# Scene settings (scene_main.html)
No code needed: open **admin.html**, scroll to **Scene settings**, change what you like and press **Save**. Then refresh the scene (in OBS: the browser source's **Refresh** button).

What you can change there: the title and the lines under it, **Show/Hide for the stream stats** and **your live stream's video ID** (at the bottom, under *Your live stream*: the stream stats and the chat use it, and stay hidden while it's empty), the **main font**, the **Style** (colours, card roundness and borders, name and count alignment, hide ranks/pictures/names/counts/growth/little charts, a background picture, an optional looping **background video** (none is included; give it the address of your own .mp4 or .webm), font, size, weight, italic, letter case and spacing for the channel name, the count and the rank number, **presets** (ready-made looks: Clean dark, Neon, Retro, Minimal light, Bold, Thin, Big counts), and a **Custom CSS** box for anything else), the **loading screen** (text, spinner on/off and colour, logo on/off and picture, background darkness, the "done" text), the **growth effects** (the snow, bars and fires on a channel's number: turn them all off, make them easier or harder with one number, or change where each one starts and switch single fires off) and the Christmas look.

• **Title** — the big title (bold part and the rest) and the browser tab name.

• **Lines under the title** — they take turns: the first line, your season (with an optional website next to it), and "STREAM HOSTED BY" your name. Leave one empty to hide it. You can also set how many seconds each line stays.

• **Christmas look** (snow and lights) — between two dates (December 1 to January 6 by default), always, or never.

The settings are saved in `scene.json`. **Fill in the defaults** puts the original text back.

# Keyboard shortcuts
Press these while the page is open. **In OBS:** right-click the browser source → **Interact**, click inside the page, then press the key. Your choice is remembered (separately in OBS and in your browser).

**scene_main.html**

| Key | What it does |
|---|---|
| **D** | Light / dark theme (dark also switches to the dark cards) |
| **L** | Card layout: chart cards / dark cards |
| **C** | Christmas look on / off (until the next Christmas season starts or ends) |
| **O** | Counter style: odometer / NumberFlow (NumberFlow is smoother but uses more CPU) |

**fysc3_top105.html** — **O** switches the counter style too.

You can also set them in the page address, which is handy for an OBS browser source (the address wins over the keys when the page loads):
`scene_main.html?theme=dark` (or `light`), `?layout=mdm` (dark cards) or `?layout=chart`, `?christmas=on` (or `off`), `?counter=numberflow` (or `odometer`). Combine them with `&`, like `scene_main.html?theme=dark&christmas=off`.

# Nightbot commands
Every command sends the command type and your **command key**, never an amount:

```
$(user) $(urlfetch https://YOUR-SERVER/post/$(userid)/video/?key=YOUR-COMMAND-KEY)
```

• The amount comes from commands.html. Old commands that still end in a number (`/post/$(userid)/video/180000?key=...`) keep working, but the number is ignored.

• The command key is made for you on the first start, in `commandKey.json`. It stops other people from calling your commands directly. Keep it out of chat. If it leaks, press **Make a new key** in commands.html: the old key stops working right away (no restart), then copy your Nightbot commands again. (If you set the key with `FYSC_COMMAND_KEY` instead, change it there and restart.)

• Nightbot can't reach `localhost`, so your server needs a public address — see **Going live** below.

# Going live (cloudflared)
Nightbot, and anyone watching your stream pages from another PC, can only reach your server through a public address. FYSC uses a free Cloudflare **quick tunnel** for that — no account or domain needed.

1. cloudflared installs itself: `setup.bat` (or the first `npm run live`) downloads the official build into the `runtime` folder. Nothing to do. (If you'd rather install it yourself: `winget install --id Cloudflare.cloudflared`, `brew install cloudflared`, or https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ — FYSC uses that one if it finds it.)
2. Run `npm run live`. It starts the server, the built-in proxy and the tunnel, and prints your address, like `https://something-random.trycloudflare.com`.
3. Open **commands.html** — it fills in the tunnel address by itself, so the Copy buttons give you the right Nightbot commands.

The address **changes every time the tunnel starts**. After a restart, copy your Nightbot commands again from commands.html. (Already running the server with `npm start`? `npm run tunnel` adds just the tunnel.) If you have your own domain, you can type it into commands.html instead.

# Built-in proxy
`npm run live` puts a small proxy (`proxy.js`) between the tunnel and the server, so the server itself is only reachable from your PC:

`internet → cloudflared tunnel → proxy (port 3334) → server (port 3333)`

• **Admin stays on your PC.** The admin panel's actions, saving in commands.html, Scene settings, set subs/growth, merges and announcements only work on the PC that runs FYSC. Admin passwords sent from the internet are thrown away, so nobody can guess yours from outside.

• **Old routes that change data without a password** (like `/insaneboost`) are blocked from the internet.

• **Rate limits:** pages per visitor, login/sign-up attempts per visitor, and chat commands per channel (Nightbot sends everyone's commands from its own servers, so they're counted per channel instead of per IP).

• The proxy and the server share a secret in `proxySecret.txt` (made on the first start), so the server's website routes only accept requests that came through the proxy.

Settings (environment variables): `PROXY_PORT` (default 3334), `PROXY_PAGE_RATE` (page requests per second per visitor, default 40), `PROXY_AUTH_RATE` (logins per minute, default 10), `PROXY_CHAT_RATE` (commands per 10 seconds per channel, default 30), `PROXY_ADMIN_FROM_INTERNET=1` (allow admin through the tunnel — not recommended). `npm run proxy` starts only the proxy.

# Your data files
These are made on the first start and are in `.gitignore`, so your season's data stays on your PC and never ends up on GitHub:

`fakecounts_data.json` (channels), `commands.json` (commands.html), `scene.json` (Scene settings), `admin_panel_secret.json` (admin password), `commandKey.json` (Nightbot key), `proxySecret.txt` (proxy ↔ server secret), `channelAuth.json` (website logins), `Keys.json` (the key the counter pages use), `ytkeys.json` (your YouTube API keys, optional), and the other data files the server writes. Rolling backups of them go into `backups/`.

Back these up before you move to another PC.

## Example channels
A new download starts with **no channels** — they appear as your chat uses the commands. To see how the pages look first, use the 6 made-up channels in `fakecounts_data.example.json`:

- `setup.bat` asks if you want them (only when you don't have a `fakecounts_data.json` yet), or
- do it yourself: with FYSC stopped, copy `fakecounts_data.example.json` and rename the copy to `fakecounts_data.json`.

Don't do this if you already have a `fakecounts_data.json` — it would replace your channels. To go back to empty, stop FYSC and delete `fakecounts_data.json`.

## Profile pictures
The pages show each channel's YouTube picture. If it doesn't load, they ask FYSC (`/avatar/<channel id>`), which answers with the first one that works:

1. **Your own picture:** `avatars/custom/<channel id>.png` (or `.jpg`, `.webp`, `.gif`). FYSC never replaces these.
2. **The saved copy, if it's less than a day old** (it came from the sources below anyway).
3. **YouTube**, fetched by FYSC itself.
4. **The channel's YouTube page** (the picture on it, no API key needed).
5. **banner.yt** (its "Y" picture for unknown channels is skipped).
6. **unavatar.io**.
7. **The saved copy, however old:** `avatars/<channel id>.jpg`. This is the backup when every online source fails.
8. **The default picture:** a faceless grey person, or your own `avatars/custom/default.png` (or `.jpg`, `.webp`, `.gif`, `.svg`).

Whatever 3–6 find is saved in `avatars/`. FYSC also saves every channel's YouTube picture there in the background (one every 1.5 seconds) and again when a channel changes its picture, so the backup exists before YouTube ever fails. Each picture is about 5 KB (5,000 channels ≈ 25 MB), and saved pictures of channels that are no longer on the board are deleted every 6 hours.

The `avatars/` folder is made on the first start and stays on your PC (it's in `.gitignore`). Back it up with your data files if you want to keep the saved pictures. `FYSC_SAVE_AVATARS=0` turns off the saving in the background.

# Optional settings
• `alertConfig.json` — `{ "discordWebhookUrl": "..." }` posts crash alerts to a Discord channel.

• Discord bot: set `DISCORD_BOT_TOKEN` (your bot's token) and `FYSC_SERVER_URL` (default `http://127.0.0.1:3333`), then `npm run bot`. Never put a token in a file you commit.

# [IMPORTANT] REQUIRED FILES NEEDED
• Node.js v18.2.0 or above (`setup.bat` downloads it for you on Windows if it's missing)

• Fonts: Roboto, Arimo, Gotham (or Montserrat)
