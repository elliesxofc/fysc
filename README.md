# HEXZD FYSC - Open Source Project
This is a open-sourced project for HEXZD FYSC, this can be used for everyone to use it for their seasons in FYSC.

# How to run FYSC?
• Download the code: `git clone https://github.com/elliesxofc/fysc.git` (or the green **Code** button → **Download ZIP**, then extract it with WinRAR or 7Zip).

• Open the terminal in the `fysc` folder.

• Install the required node module files from *npm* using the command: `npm i`.

• Run `npm start`. The first start creates your own data files (they are not part of the repo, see below).

• Open http://localhost:3333 — the port is 3333. To use another one, start it with the `PORT` environment variable (for example `PORT=5555 npm start`, or on Windows PowerShell `$env:PORT=5555; npm start`).

To update later, run `git pull` in the folder. Your data files are never overwritten by an update.

If you don't understand from how it works, I have a tutorial video for you.

**Link: it's not released yet**

# Admin panel and commands
• Open `adminConfig.json` (made on the first start) and set a password: `{ "adminPassword": "something long" }`. You can also use the `FYSC_ADMIN_PASSWORD` environment variable. While it's empty, admin actions are refused.

• **http://localhost:3333/admin.html** — rename, set subs, set growth, reset, add channels, refresh the chart.

• **http://localhost:3333/commands.html** — the hub for every chat command: how many subs each one can give, its reply, on/off, and your own custom commands. It also gives you the line to paste into Nightbot for each one.

• `commands_to_read.txt` — all the default Nightbot commands plus a custom example.

Nightbot commands only send the command type, never the amount:

```
$(user) $(urlfetch https://YOUR-SERVER/post/$(userid)/video/)
```

The amount comes from commands.html. Old commands that still end in a number (`/post/$(userid)/video/180000`) keep working, but the number is ignored.

# Your data files
These are made on the first start and are in `.gitignore`, so your season's data stays on your PC and never ends up on GitHub:

`fakecounts_data.json` (channels), `commands.json` (commands.html), `adminConfig.json` (admin password), `Keys.json` (the key the counter pages use), `ytkeys.json` (your YouTube API keys, optional), and the other data files the server writes.

Back these up before you move to another PC.

# Discord bot (optional)
`npm i discord.js discord-api-types @discordjs/builders`, then set `DISCORD_BOT_TOKEN` (your bot's token) and `FYSC_SERVER` (default `http://localhost:3333`) and run `npm run bot`. Never put a token in a file you commit.

# [IMPORTANT] REQUIRED FILES NEEDED
• Node.js v18.2.0 or above

• Fonts: Roboto, Arimo, Gotham (or Montserrat)
