try {
// Everything from discord.js v14 itself; @discordjs/builders and
// discord-api-types were never installed, so the bot couldn't start.
const {
    Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder,
    PermissionFlagsBits, InteractionContextType, MessageFlags, escapeMarkdown
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const botAdmin = require('./botAdmin');
const botMerge = require('./botMerge');

// Slash commands only need Guilds; no privileged intents to turn on.
// Shows as Do Not Disturb from the moment it logs in.
const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    presence: { status: 'dnd' }
});

// The slash commands. Registered as the bot's whole set on every start,
// so a command taken out of this list also disappears from Discord.
// /channel is for everyone; the rest are for the server's admin role (see
// botAdmin.isBotAdmin), checked by the bot when they're used.
// Adds /admin merge channel to the /admin command that botAdmin builds.
const adminCommand = botAdmin.commands.find(command => command.name === 'admin');
if (adminCommand) botMerge.addToAdminCommand(adminCommand);
else console.error('[botMerge] no /admin command found in botAdmin.commands, so merge was not added.');

const commands = [
    ...botAdmin.commands,
    new SlashCommandBuilder()
        .setName('channel')
        .setDescription("Check a channel's statistics.")
        .addStringOption(option => option
            .setName('channel')
            .setDescription('Start typing a channel name')
            .setRequired(true)
            .setAutocomplete(true)),
    new SlashCommandBuilder()
        .setName('setupdates')
        .setDescription('Post the daily sub count and milestone updates in this channel (admin role only).')
        .setContexts(InteractionContextType.Guild),
    new SlashCommandBuilder()
        .setName('stopupdates')
        .setDescription('Stop posting the daily sub count and milestone updates in this server (admin role only).')
        .setContexts(InteractionContextType.Guild),
    new SlashCommandBuilder()
        .setName('track')
        .setDescription("Post a Subscriber Update each time this channel's count steps up (admin role only).")
        .setContexts(InteractionContextType.Guild)
        .addStringOption(option => option
            .setName('channel')
            .setDescription('Start typing a channel name')
            .setRequired(true)
            .setAutocomplete(true)),
    new SlashCommandBuilder()
        .setName('untrack')
        .setDescription('Stop the Subscriber Update posts for a channel (admin role only).')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(option => option
            .setName('channel')
            .setDescription('Pick a tracked channel')
            .setRequired(true)
            .setAutocomplete(true))
]
.map(command => command.toJSON());

const rest = new REST({ version: '9' }).setToken(process.env.DISCORD_BOT_TOKEN);

(async () => {
    try {
        console.log('Started refreshing application (/) commands.');

        await rest.put(
            Routes.applicationCommands('1124334372829528145'),
            { body: commands }
        );

        console.log('Successfully reloaded application (/) commands.');
    } catch (error) {
        console.error(error);
    }
})();

client.once('ready', () => {
    console.log(`Logged in as ${client.user.tag}`);
    startUpdates();
});

// ---------------------------------------------------------------------
// /channel: one channel's stats, read from the FYSC server (server.js),
// the same feed and growth numbers the scene shows.
// ---------------------------------------------------------------------
// server.js on this PC (fastify.listen(3333, ...)). It used to point at
// server_friend.js's port 5213, which isn't what runs here, so every
// lookup failed with "Can't reach the FYSC server". 127.0.0.1 rather than
// localhost: newer Node can resolve localhost to IPv6 ::1, while the server
// only listens on IPv4 (0.0.0.0). Set FYSC_SERVER_URL to run the bot
// against another server (e.g. http://127.0.0.1:5213).
const FYSC_SERVER_URL = (process.env.FYSC_SERVER_URL || 'http://127.0.0.1:3333').replace(/\/+$/, '');
const LIVE_LIST_URL = FYSC_SERVER_URL + '/top50_youtube_hexzd/live?akey=fysc-local-key&skey=fysc-local-secret';
// Same exclusions as scene_main.html, so ranks match the chart.
// 'FYSC ERROR' is a sentinel record the API returns, not a channel.
const EXCLUDED = ['RyanTheYT', 'YouTube Movies', 'Gaming', 'Music', 'Jarold', 'Orestas', 'Alex YT', 'FYSC ERROR'];
const LIST_CACHE_MS = 2000;
// Server requests give up after this long, so a reply never sits on
// "thinking..." and the update loops never stall.
const SERVER_TIMEOUT_MS = 10000;

// The whole list, ranked like the chart. Cached for a couple of seconds,
// since the name suggestions ask for it on every keystroke; short enough
// that the Subscriber Update times (checked every API_POLL_MS) stay close.
let listCache = null;
let listCachedAt = 0;
async function getRankedChannels() {
    if (listCache && Date.now() - listCachedAt < LIST_CACHE_MS) return listCache;
    const res = await fetch(LIVE_LIST_URL, { cache: 'no-store', signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) });
    const d = await res.json();
    // {error: true} means the server didn't accept the akey/skey in
    // LIVE_LIST_URL (they have to be in that server's Keys.json).
    if (!Array.isArray(d)) throw new Error('FYSC server returned no channel list' + (d && d.error ? ' (API key rejected)' : ''));
    listCache = d
        .filter(c => c && c.cid && EXCLUDED.indexOf(c.cname) === -1)
        .map(c => Object.assign({}, c, { subs: Math.round(c.subscriberCountRealEst) || 0 }))
        .sort((a, b) => b.subs - a.subs)
        .map((c, i) => Object.assign(c, { rank: i + 1 }));
    listCachedAt = Date.now();
    return listCache;
}

const fmt = n => Math.round(n).toLocaleString('en-US');

// "MrBeast — 2,333,303 subs", within Discord's 100-character limit.
function channelChoiceName(c) {
    const tail = ' — ' + fmt(c.subs) + ' subs';
    let name = '#' + c.rank + ' ' + (c.cname || c.cid);
    if (name.length + tail.length > 100) name = name.slice(0, 99 - tail.length) + '…';
    return name + tail;
}

// Up to 25 suggestions for what's typed: names starting with it first,
// then names containing it, each biggest first. Nothing typed: the top 25.
async function suggestChannels(typed) {
    return suggestFrom(await getRankedChannels(), typed);
}

// The same, but only among the given channel IDs (for /untrack).
async function suggestChannelsFrom(cids, typed) {
    const set = new Set(cids);
    return suggestFrom((await getRankedChannels()).filter(c => set.has(c.cid)), typed);
}

function suggestFrom(list, typed) {
    const q = (typed || '').trim().toLowerCase();
    const matches = !q ? list : list
        .filter(c => (c.cname || '').toLowerCase().includes(q))
        .sort((a, b) => {
            const as = (a.cname || '').toLowerCase().startsWith(q) ? 0 : 1;
            const bs = (b.cname || '').toLowerCase().startsWith(q) ? 0 : 1;
            return as - bs || b.subs - a.subs;
        });
    return matches.slice(0, 25).map(c => ({ name: channelChoiceName(c), value: c.cid }));
}

// A picked suggestion sends the channel ID; something typed without picking
// one is matched by ID, then exact name, then the biggest name containing it.
async function findChannel(value) {
    const list = await getRankedChannels();
    const q = (value || '').trim().toLowerCase();
    return list.find(c => c.cid === value)
        || list.find(c => (c.cname || '').toLowerCase() === q)
        || list.find(c => (c.cname || '').toLowerCase().includes(q))
        || null;
}

// The "+X/day" the scene shows: the middle of the channel's min and max
// growth, times any random-effect boost running on it (its own and an
// all-channels one stack, like effectBoostMultiplier in server.js).
// null if the server doesn't answer.
async function getDailyGrowth(cid) {
    try {
        const [growthRes, effectRes] = await Promise.all([
            fetch(FYSC_SERVER_URL + '/api/public/fakecounts/' + encodeURIComponent(cid), { cache: 'no-store', signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) }),
            fetch(FYSC_SERVER_URL + '/effectEvent', { cache: 'no-store', signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) })
        ]);
        const growth = await growthRes.json();
        const params = growth && Array.isArray(growth.DataContents)
            && growth.DataContents.find(x => x && x.name === 'ChannelEstParams');
        const v = params && params.value;
        if (!v || !Number.isFinite(v.subGainMin) || !Number.isFinite(v.subGainMax)) return null;
        let mult = 1;
        const ev = await effectRes.json().catch(() => null);
        ((ev && ev.boosts) || []).forEach(b => {
            if (b.until > ev.serverNow && b.mult && (b.allChannels || b.cid === cid)) mult *= b.mult;
        });
        return { perDay: (v.subGainMin + v.subGainMax) / 2 * mult, mult: mult };
    } catch (err) {
        return null;
    }
}

async function buildChannelEmbed(c) {
    const list = await getRankedChannels();
    const above = list[c.rank - 2];
    const below = list[c.rank];
    const growth = await getDailyGrowth(c.cid);

    const embed = new EmbedBuilder()
        .setTitle(('Channel Statistics for ' + (c.cname || c.cid)).slice(0, 256))
        .setColor(0x2ecc71)
        .addFields(
            { name: ' Rank', value: '#' + c.rank + ' of ' + fmt(list.length), inline: true },
            { name: ' Subscribers', value: fmt(c.subs), inline: true }
        )
        .setFooter({ text: "Liliana's Utilities" })
        .setTimestamp();
    if (growth) {
        const boost = growth.mult !== 1 ? ' (' + growth.mult + 'X boost)' : '';
        embed.addFields(
            { name: ' Growth/Day', value: (growth.perDay < 0 ? '' : '+') + fmt(growth.perDay) + boost, inline: true },
            { name: '⏱️ Growth/Hour', value: (growth.perDay < 0 ? '' : '+') + fmt(growth.perDay / 24), inline: true }
        );
    }
    embed.addFields(
        above
            ? { name: '⬆️ Gap to #' + above.rank, value: fmt(above.subs - c.subs) + ' behind ' + (above.cname || above.cid) }
            : { name: '⬆️ Gap Above', value: 'None, this is #1' },
        below
            ? { name: '⬇️ Lead over #' + below.rank, value: fmt(c.subs - below.subs) + ' ahead of ' + (below.cname || below.cid) }
            : { name: '⬇️ Lead Below', value: 'None, this is the last channel' }
    );
    if (c.cimage) embed.setThumbnail(c.cimage);
    // YouTube channel IDs are 24 characters; link those to the channel.
    if (c.cid.length === 24) embed.setURL('https://www.youtube.com/channel/' + c.cid);
    return embed;
}

// ---------------------------------------------------------------------
// Updates: a daily sub count summary and milestone posts, in the channel
// each server picked with /setupdates.
// ---------------------------------------------------------------------
// botState.json keeps, across restarts:
//   updateChannels: { guildId: channelId } from /setupdates
//   milestones:     { cid: the highest milestone already counted }
//   daily:          { date, counts: { cid: subs } } -- the day the next
//                   summary covers, and every count when it started
//   tracked:        { guildId: [cid, ...] } from /track
//   apiSteps:       { cid: { count, at, perDay, avgPerDay } } -- each tracked
//                   channel's last Subscriber Update step
const STATE_PATH = path.join(__dirname, 'botState.json');
const UPDATE_POLL_MS = 15000;
const API_POLL_MS = 2000;
const DAILY_TOP = 25;
const DAILY_GAINERS = 5;

let state = { updateChannels: {}, milestones: {}, daily: null, tracked: {}, apiSteps: {} };
try {
    state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')));
} catch (err) {
    // first run, or no file yet
}
function saveState() {
    try {
        fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error('Failed to save botState.json:', err.message);
    }
}

// The admin commands keep each server's admin role in the same state.
botAdmin.init({
    serverUrl: FYSC_SERVER_URL,
    state: state,
    saveState: saveState,
    findChannel: findChannel,
    suggestChannels: suggestChannels
});
botMerge.init({
    serverUrl: FYSC_SERVER_URL,
    findChannel: findChannel,
    suggestChannels: suggestChannels
});

// 1K, 2.5K, 5K, 10K, 25K, 50K, ... up to 1T.
const MILESTONES = [];
for (let p = 1e3; p <= 1e12; p *= 10) {
    MILESTONES.push(p, p * 2.5, p * 5);
}
function milestoneAtOrBelow(n) {
    let best = 0;
    for (const m of MILESTONES) if (m <= n) best = m;
    return best;
}

// 2.5M, 1B, 250K.
function shortNum(n) {
    const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [v, u] of units) if (n >= v) return Number((n / v).toPrecision(3)) + u;
    return String(n);
}

// The stream's day (UTC+2, like the scene's clock), as YYYY-MM-DD.
function streamDate(ms) {
    return new Date(ms + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// "10/31/2026 (Saturday)", like the scene's clock.
function formatStreamDate(isoDate) {
    const [y, m, d] = isoDate.split('-');
    return m + '/' + d + '/' + y + ' (' + WEEKDAYS[new Date(isoDate + 'T00:00:00Z').getUTCDay()] + ')';
}

// To every server's updates channel, or only those in guildIds.
async function postUpdate(embed, guildIds) {
    for (const [guildId, channelId] of Object.entries(state.updateChannels)) {
        if (guildIds && !guildIds.includes(guildId)) continue;
        try {
            const channel = await client.channels.fetch(channelId);
            await channel.send({ embeds: [embed] });
        } catch (err) {
            console.error('Update post to ' + guildId + '/' + channelId + ' failed:', err.message);
        }
    }
}

function channelName(c) {
    return escapeMarkdown(c.cname || c.cid);
}

// A channel that reached a new milestone gets one post, for the highest
// one it passed. Each channel is counted from where it was when the bot
// first saw it (so starting up doesn't post every channel's milestones),
// and only higher milestones post after that, so dipping back under one
// and crossing it again doesn't repeat it.
function checkMilestones(list) {
    let changed = false;
    for (const c of list) {
        const m = milestoneAtOrBelow(c.subs);
        const last = state.milestones[c.cid];
        if (last === undefined) {
            state.milestones[c.cid] = m;
            changed = true;
            continue;
        }
        if (m <= last) continue;
        state.milestones[c.cid] = m;
        changed = true;
        const embed = new EmbedBuilder()
            .setTitle((' ' + (c.cname || c.cid) + ' hit ' + shortNum(m) + ' subscribers!').slice(0, 256))
            .setDescription('Now at **' + fmt(c.subs) + '** subscribers, ranked **#' + c.rank + '**.')
            .setColor(0xf1c40f)
            .setFooter({ text: "Liliana's Utilities" })
            .setTimestamp();
        if (c.cimage) embed.setThumbnail(c.cimage);
        if (c.cid.length === 24) embed.setURL('https://www.youtube.com/channel/' + c.cid);
        postUpdate(embed);
    }
    if (changed) saveState();
}

// At the stream's midnight (UTC+2), a summary of the day just ended: the
// top channels with their counts and how much each gained that day, and
// the day's biggest gainers. The first time it runs it just starts the
// day, since there's nothing to compare against yet.
function checkDaily(list) {
    const today = streamDate(Date.now());
    const counts = {};
    list.forEach(c => { counts[c.cid] = c.subs; });
    if (!state.daily) {
        state.daily = { date: today, counts: counts };
        saveState();
        return;
    }
    if (state.daily.date === today) return;

    const before = state.daily.counts;
    const gain = c => (before[c.cid] === undefined ? null : c.subs - before[c.cid]);
    const signed = n => (n < 0 ? '-' : '+') + fmt(Math.abs(n));
    const lines = list.slice(0, DAILY_TOP).map(c => {
        const g = gain(c);
        return '**#' + c.rank + '** ' + channelName(c) + ' — ' + fmt(c.subs) + (g === null ? '' : ' (' + signed(g) + ')');
    });
    const gainers = list
        .map(c => ({ c: c, g: gain(c) }))
        .filter(x => x.g !== null && x.g > 0)
        .sort((a, b) => b.g - a.g)
        .slice(0, DAILY_GAINERS)
        .map((x, i) => (i + 1) + '. ' + channelName(x.c) + ' — ' + signed(x.g));
    const total = list.reduce((sum, c) => sum + c.subs, 0);
    const totalBefore = Object.values(before).reduce((sum, n) => sum + n, 0);

    const embed = new EmbedBuilder()
        .setTitle(' Daily Sub Count — ' + formatStreamDate(state.daily.date))
        .setDescription(lines.join('\n'))
        .setColor(0x5865f2)
        .addFields(
            { name: ' Biggest Gainers', value: gainers.join('\n') || 'Nobody gained today.' },
            { name: ' Channels', value: fmt(list.length), inline: true },
            { name: ' Total Subscribers', value: fmt(total) + ' (' + signed(total - totalBefore) + ')', inline: true }
        )
        .setFooter({ text: "Liliana's Utilities" })
        .setTimestamp();
    postUpdate(embed);

    state.daily = { date: today, counts: counts };
    saveState();
}

// ---------------------------------------------------------------------
// Subscriber Updates: for each channel a server tracked with /track, a
// post every time its rounded count changes -- the count YouTube itself
// would show (243,812 -> 243,000), so a post means "the public count just
// moved a step", not every single sub.
// ---------------------------------------------------------------------
// YouTube's public rounding: exact under 1,000, otherwise the first three
// digits with the rest zeroed (rounded down).
function roundedSubCount(n) {
    n = Math.max(0, Math.floor(n));
    if (n < 1000) return n;
    const step = Math.pow(10, String(n).length - 3);
    return Math.floor(n / step) * step;
}

// Discord's own timestamp markup, so every viewer sees the time in their
// own timezone ("January 12, 2026 at 3:19 PM").
const discordTime = ms => '<t:' + Math.floor(ms / 1000) + ':f>';

function formatElapsed(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    return Math.floor(total / 3600) + 'h ' + Math.floor(total % 3600 / 60) + 'm ' + (total % 60) + 's';
}

function guildsTracking(cid) {
    return Object.keys(state.tracked).filter(g => state.tracked[g].includes(cid));
}

// Measured gain per day between two steps: the step's size over the time
// it took. null when it can't be measured (no previous time, no time
// passed).
function stepPerDay(count, prevCount, prevAt, now) {
    if (prevAt === null || prevAt === undefined || !(now > prevAt)) return null;
    return (count - prevCount) * 86400000 / (now - prevAt);
}

function buildApiEmbed(c, count, prev, perDay, avgPerDay, now) {
    const embed = new EmbedBuilder()
        .setTitle(('Subscriber Update for ' + (c.cname || c.cid)).slice(0, 256))
        .setColor(count >= prev.count ? 0x2ecc71 : 0xe74c3c) // red for a step down (a sub audit)
        .addFields(
            { name: '◀️ Previous Sub Count', value: fmt(prev.count), inline: true },
            { name: ' Current Sub Count', value: fmt(count), inline: true },
            { name: ' Previous Update Time', value: discordTime(prev.at) },
            { name: '⏰ Current Update Time', value: discordTime(now) },
            { name: '⏳ Time Elapsed', value: formatElapsed(now - prev.at) },
            { name: ' Exact Time (UTC)', value: new Date(now).toISOString() }
        )
        .setFooter({ text: "Liliana's Utilities" })
        .setTimestamp(now);
    // The averages are measured: this step's size over the time since the
    // previous update (52.0B -> 52.1B in 33m 14s = 180.5M/hour). They used
    // to show the board's configured "+X/day" instead, which didn't match
    // the counts in the post. "was" is the previous step's average.
    if (avgPerDay !== null) {
        const signed = n => (n < 0 ? '-' : '') + fmt(Math.abs(n));
        const was = prev.avgPerDay !== null && prev.avgPerDay !== undefined;
        embed.addFields(
            { name: 'Average Subs/Day', value: '**' + signed(avgPerDay) + '**' + (was ? ' (was ' + signed(prev.avgPerDay) + ')' : ''), inline: true },
            { name: 'Average Subs/Hour', value: '**' + signed(avgPerDay / 24) + '**' + (was ? ' (was ' + signed(prev.avgPerDay / 24) + ')' : ''), inline: true }
        );
    }
    // The "+X/day" the board shows (configured growth, with any boost).
    if (perDay !== null) {
        embed.addFields({ name: 'Board Growth/Day', value: (perDay < 0 ? '' : '+') + fmt(perDay), inline: true });
    }
    if (c.cimage) embed.setThumbnail(c.cimage);
    return embed;
}

// A newly tracked channel's first step only sets its baseline (`at` null
// until then): when it's first seen, its count could have stepped any
// time before, so posting it would show a made-up "previous update" time.
async function checkApiSteps(list) {
    const trackedCids = new Set([].concat(...Object.values(state.tracked)));
    let changed = false;
    // A channel nobody tracks any more starts fresh if it's tracked again,
    // instead of its next post comparing against a step from back then.
    for (const cid of Object.keys(state.apiSteps)) {
        if (!trackedCids.has(cid)) {
            delete state.apiSteps[cid];
            changed = true;
        }
    }
    const now = Date.now();
    for (const c of list) {
        if (!trackedCids.has(c.cid)) continue;
        const count = roundedSubCount(c.subs);
        const prev = state.apiSteps[c.cid];
        if (!prev) {
            state.apiSteps[c.cid] = { count: count, at: null, perDay: null, avgPerDay: null };
            changed = true;
            continue;
        }
        if (prev.count === count) continue;
        const avgPerDay = stepPerDay(count, prev.count, prev.at, now);
        // Set before the growth fetch, so the next tick can't post this
        // same step again while it's waiting.
        state.apiSteps[c.cid] = { count: count, at: now, perDay: prev.perDay, avgPerDay: avgPerDay };
        changed = true;
        const growth = await getDailyGrowth(c.cid);
        const perDay = growth ? growth.perDay : null;
        state.apiSteps[c.cid].perDay = perDay;
        if (prev.at !== null) postUpdate(buildApiEmbed(c, count, prev, perDay, avgPerDay, now), guildsTracking(c.cid));
    }
    if (changed) saveState();
}

function startUpdates() {
    const tick = async () => {
        try {
            const list = await getRankedChannels();
            checkMilestones(list);
            checkDaily(list);
        } catch (err) {
            // FYSC server down: try again next tick
        }
    };
    tick();
    setInterval(tick, UPDATE_POLL_MS);

    let apiBusy = false;
    setInterval(async () => {
        if (apiBusy) return;
        apiBusy = true;
        try {
            await checkApiSteps(await getRankedChannels());
        } catch (err) {
            // FYSC server down: try again next tick
        }
        apiBusy = false;
    }, API_POLL_MS);
}

// Every command but /channel (and /setadminrole, which Discord already
// limits to server administrators).
const ADMIN_ONLY = ['admin', 'setupdates', 'stopupdates', 'track', 'untrack'];

client.on('interactionCreate', async interaction => {
    if (interaction.isButton() && interaction.customId.startsWith('admin-remove')) {
        return botAdmin.handleButton(interaction).catch(err => console.error('Admin button failed:', err));
    }

    if (interaction.isAutocomplete()) {
        try {
            if (interaction.commandName === 'admin') {
                return botMerge.isMerge(interaction)
                    ? await botMerge.handleAutocomplete(interaction)
                    : await botAdmin.handleAutocomplete(interaction);
            }
            if (ADMIN_ONLY.includes(interaction.commandName) && !botAdmin.isBotAdmin(interaction)) return await interaction.respond([]);
            const typed = interaction.options.getFocused();
            // /untrack only offers this server's tracked channels.
            await interaction.respond(interaction.commandName === 'untrack'
                ? await suggestChannelsFrom(state.tracked[interaction.guildId] || [], typed)
                : await suggestChannels(typed));
        } catch (err) {
            // Server down or too slow (Discord gives 3s): say so in the list
            // itself, instead of an empty one that reads "no matches".
            console.error('/' + interaction.commandName + ' suggestions failed:', err.message);
            await interaction.respond([{
                name: ("Can't reach the FYSC server"),
                value: '__server_unreachable__'
            }]).catch(() => {});
        }
        return;
    }

    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;

    if (commandName === 'setadminrole') return botAdmin.handleSetAdminRole(interaction);
    if (ADMIN_ONLY.includes(commandName) && !botAdmin.isBotAdmin(interaction)) {
        return interaction.reply({ content: botAdmin.denyText(interaction), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    if (commandName === 'admin') {
        return botMerge.isMerge(interaction) ? botMerge.handleMerge(interaction) : botAdmin.handleAdmin(interaction);
    }

    if (commandName === 'channel') {
        await interaction.deferReply();
        try {
            const c = await findChannel(interaction.options.getString('channel'));
            if (!c) {
                return await interaction.editReply("Couldn't find that channel. Start typing its name and pick it from the list.");
            }
            await interaction.editReply({ embeds: [await buildChannelEmbed(c)] });
        } catch (err) {
            console.error('/channel failed:', err);
            await interaction.editReply("Couldn't reach the FYSC server right now. Try again in a bit.");
        }
        return;
    }

    if (commandName === 'setupdates') {
        // The bot's own permissions in this channel.
        const need = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
        if (!interaction.appPermissions || !interaction.appPermissions.has(need)) {
            return await interaction.reply({
                content: "I can't post here. Give me View Channel, Send Messages and Embed Links in this channel, then try again.",
                flags: MessageFlags.Ephemeral
            });
        }
        state.updateChannels[interaction.guildId] = interaction.channelId;
        saveState();
        return await interaction.reply({
            content: 'Done! The daily sub count (at midnight UTC+2) and milestone updates will be posted in <#' + interaction.channelId + '>.',
            flags: MessageFlags.Ephemeral
        });
    }

    if (commandName === 'stopupdates') {
        const had = !!state.updateChannels[interaction.guildId];
        delete state.updateChannels[interaction.guildId];
        saveState();
        return await interaction.reply({
            content: had ? 'Stopped. No more daily sub count, milestone or Subscriber Update posts in this server.' : "This server didn't have updates turned on.",
            flags: MessageFlags.Ephemeral
        });
    }

    if (commandName === 'track' || commandName === 'untrack') {
        let c;
        try {
            c = await findChannel(interaction.options.getString('channel'));
        } catch (err) {
            return await interaction.reply({ content: "Couldn't reach the FYSC server right now. Try again in a bit.", flags: MessageFlags.Ephemeral });
        }
        if (!c) {
            return await interaction.reply({ content: "Couldn't find that channel. Start typing its name and pick it from the list.", flags: MessageFlags.Ephemeral });
        }
        const mine = state.tracked[interaction.guildId] || [];
        const name = escapeMarkdown(c.cname || c.cid);
        if (commandName === 'track') {
            if (!mine.includes(c.cid)) state.tracked[interaction.guildId] = mine.concat(c.cid);
            saveState();
            const where = state.updateChannels[interaction.guildId];
            return await interaction.reply({
                content: 'Tracking **' + name + '**. ' + (where
                    ? 'Its Subscriber Updates will be posted in <#' + where + '>, starting from its second step (the first one sets the starting point).'
                    : 'No updates channel is set yet; run `/setupdates` in the channel you want them in.'),
                flags: MessageFlags.Ephemeral
            });
        }
        if (!mine.includes(c.cid)) {
            return await interaction.reply({ content: '**' + name + "** isn't tracked in this server.", flags: MessageFlags.Ephemeral });
        }
        state.tracked[interaction.guildId] = mine.filter(cid => cid !== c.cid);
        if (!state.tracked[interaction.guildId].length) delete state.tracked[interaction.guildId];
        saveState();
        return await interaction.reply({ content: 'Stopped tracking **' + name + '**.', flags: MessageFlags.Ephemeral });
    }
});

// Put your bot token in the DISCORD_BOT_TOKEN environment variable (never in this file).
client.login(process.env.DISCORD_BOT_TOKEN);

} catch(err) {

}