// botAdmin.js
// The admin panel's controls as Discord slash commands (/admin ...), for
// the members of one role per server (set with /setadminrole) and the
// server's own administrators. Every action goes through the server's
// token-gated admin API (adminApi.js, /admin/api), signed in with the
// same admin password the panel uses -- FYSC_ADMIN_PASSWORD or "password"
// in admin_panel_secret.json -- so nothing secret is in the bot's code.
'use strict';

const fs = require('fs');
const path = require('path');
const {
    SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits, InteractionContextType,
    MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown
} = require('discord.js');

const SECRET_FILE = path.join(__dirname, 'admin_panel_secret.json');
// Gives up on a server request after this long, so a reply never sits on
// "thinking..." (Discord keeps that up for 15 minutes).
const REQUEST_TIMEOUT_MS = 10000;
const CID_PATTERN = /^UC[\w-]{22}$/;
// Random effect types as the overlay's popup names them.
const EFFECT_NAMES = {
    boost5x: '5X Boost', boost3x: '3X Boost', boost3xAll: '3X Boost (all channels)',
    boost2x: '2X Boost', boost2xAll: '2X Boost (all channels)', boost05x: '0.5X Boost',
    auditGain: 'Audit Gain', auditLoss: 'Audit Loss', nothing: 'Nothing'
};

let ctx = null; // { serverUrl, state, saveState, findChannel, suggestChannels }

function init(context) {
    ctx = context;
    if (!ctx.state.adminRoles) ctx.state.adminRoles = {};
}

// ---------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------
const channelOption = (description) => option => option
    .setName('channel')
    .setDescription(description || 'Start typing a channel name')
    .setRequired(true)
    .setAutocomplete(true);
const onOff = option => option
    .setName('state')
    .setDescription('On or off')
    .setRequired(true)
    .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' });

const adminCommand = new SlashCommandBuilder()
    .setName('admin')
    .setDescription('Admin panel controls (admin role only).')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => s.setName('status').setDescription('Announcement, schedule, switches and random effects at a glance.'))
    .addSubcommand(s => s.setName('announce').setDescription('Show an announcement on the overlay now.')
        .addStringOption(o => o.setName('message').setDescription('The announcement').setRequired(true).setMaxLength(500)))
    .addSubcommand(s => s.setName('clearannouncement').setDescription('Take the announcement down.'))
    .addSubcommand(s => s.setName('schedule').setDescription('Show an announcement on the overlay later.')
        .addStringOption(o => o.setName('message').setDescription('The announcement').setRequired(true).setMaxLength(500))
        .addIntegerOption(o => o.setName('minutes').setDescription('How many minutes from now').setRequired(true).setMinValue(1).setMaxValue(10080)))
    .addSubcommand(s => s.setName('cancelschedule').setDescription('Cancel a scheduled announcement.')
        .addStringOption(o => o.setName('announcement').setDescription('Pick one').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('refresh').setDescription('Refresh the chart on every open overlay.'))
    .addSubcommand(s => s.setName('rename').setDescription("Change a channel's name on the chart.")
        .addStringOption(channelOption())
        .addStringOption(o => o.setName('name').setDescription('New name (leave out to go back to its real name)').setMaxLength(60)))
    .addSubcommand(s => s.setName('setsubs').setDescription("Set a channel's subscriber count.")
        .addStringOption(channelOption())
        .addIntegerOption(o => o.setName('count').setDescription('New subscriber count').setRequired(true).setMinValue(0)))
    .addSubcommand(s => s.setName('setgrowth').setDescription("Set a channel's growth per day.")
        .addStringOption(channelOption())
        .addIntegerOption(o => o.setName('gain').setDescription('Subscribers per day').setRequired(true)))
    .addSubcommand(s => s.setName('addchannel').setDescription('Add a YouTube channel to the chart.')
        .addStringOption(o => o.setName('id').setDescription('Channel ID (UC + 22 characters)').setRequired(true).setMinLength(24).setMaxLength(24)))
    .addSubcommand(s => s.setName('removechannel').setDescription('Take a channel off the chart (asks to confirm).')
        .addStringOption(channelOption()))
    .addSubcommand(s => s.setName('performance').setDescription('Performance mode on the overlay.').addStringOption(onOff))
    .addSubcommand(s => s.setName('growthperday').setDescription('"+X/day" labels on the overlay (off shows the sub gap).').addStringOption(onOff))
    .addSubcommand(s => s.setName('effects').setDescription('Random effects.')
        .addStringOption(o => o.setName('action').setDescription('What to do').setRequired(true)
            .addChoices({ name: 'Turn on', value: 'enable' }, { name: 'Turn off', value: 'disable' }, { name: 'Roll one now', value: 'roll' })));

const setAdminRoleCommand = new SlashCommandBuilder()
    .setName('setadminrole')
    .setDescription('Choose the role that can use the admin commands in this server.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addRoleOption(o => o.setName('role').setDescription('The admin role').setRequired(true));

// ---------------------------------------------------------------------
// Who counts as an admin
// ---------------------------------------------------------------------
// Server administrators always do (so the role can be set up, and nobody
// is locked out if it's deleted); otherwise only members of the role.
function isBotAdmin(interaction) {
    if (interaction.memberPermissions && interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) return true;
    const roleId = ctx.state.adminRoles[interaction.guildId];
    if (!roleId || !interaction.member) return false;
    const roles = interaction.member.roles;
    return Array.isArray(roles) ? roles.includes(roleId) : !!(roles && roles.cache && roles.cache.has(roleId));
}

function denyText(interaction) {
    const roleId = ctx.state.adminRoles[interaction.guildId];
    return roleId
        ? 'Only members with the <@&' + roleId + '> role can use this.'
        : 'No admin role is set for this server yet. A server administrator can set one with `/setadminrole`.';
}

// ---------------------------------------------------------------------
// The server's admin API
// ---------------------------------------------------------------------
function adminPassword() {
    if (process.env.FYSC_ADMIN_PASSWORD) return process.env.FYSC_ADMIN_PASSWORD;
    try {
        return String(JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8')).password || '');
    } catch (err) {
        return '';
    }
}

async function timedFetch(url, options) {
    try {
        return await fetch(url, Object.assign({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }, options));
    } catch (err) {
        if (err.name === 'TimeoutError') throw new Error("the FYSC server didn't answer in time.");
        throw new Error("couldn't reach the FYSC server.");
    }
}

let token = null;
async function login() {
    const password = adminPassword();
    if (!password) throw new Error("The admin password isn't set (admin_panel_secret.json).");
    const res = await timedFetch(ctx.serverUrl + '/admin/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) throw new Error(data.error || 'The server refused the admin password.');
    token = data.token;
}

// Signs in on first use, and again if the token has expired (or the
// server restarted with a new signing key).
async function api(method, pathname, body, retried) {
    if (!token) await login();
    const res = await timedFetch(ctx.serverUrl + '/admin/api' + pathname, {
        method: method,
        headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store'
    });
    if (res.status === 401 && !retried) {
        token = null;
        return api(method, pathname, body, true);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'The server answered ' + res.status + '.');
    return data;
}

// ---------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------
const fmt = n => Math.round(n).toLocaleString('en-US');
const reply = (interaction, content) => interaction.editReply({ content: content, embeds: [], components: [] });

async function channelFromOption(interaction) {
    const c = await ctx.findChannel(interaction.options.getString('channel'));
    if (!c) await reply(interaction, "Couldn't find that channel. Start typing its name and pick it from the list.");
    return c;
}
const nameOf = c => '**' + escapeMarkdown(c.cname || c.cid) + '**';

async function handleSetAdminRole(interaction) {
    // Discord hides this from non-administrators by default, but a server
    // can loosen that in its Integrations settings; this can't be loosened.
    if (!interaction.memberPermissions || !interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
        return interaction.reply({ content: 'Only server administrators can set the admin role.', flags: MessageFlags.Ephemeral });
    }
    const role = interaction.options.getRole('role');
    ctx.state.adminRoles[interaction.guildId] = role.id;
    ctx.saveState();
    await interaction.reply({
        content: 'Admin role set to <@&' + role.id + '>. Its members can now use `/admin`, `/setupdates`, `/stopupdates`, `/track` and `/untrack`.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
    });
}

async function handleAdmin(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = interaction.options.getSubcommand();
    try {
        if (sub === 'status') return await showStatus(interaction);

        if (sub === 'announce') {
            await api('POST', '/announcement', { message: interaction.options.getString('message') });
            return await reply(interaction, 'Announcement is live on the overlay.');
        }
        if (sub === 'clearannouncement') {
            await api('POST', '/announcement', { message: '' });
            return await reply(interaction, 'Announcement taken down.');
        }
        if (sub === 'schedule') {
            const sendAt = Date.now() + interaction.options.getInteger('minutes') * 60000;
            await api('POST', '/announcement/schedule', { message: interaction.options.getString('message'), sendAt: sendAt });
            return await reply(interaction, 'Scheduled for <t:' + Math.floor(sendAt / 1000) + ':f> (<t:' + Math.floor(sendAt / 1000) + ':R>).');
        }
        if (sub === 'cancelschedule') {
            await api('POST', '/announcement/schedule/cancel', { id: interaction.options.getString('announcement') });
            return await reply(interaction, 'Scheduled announcement cancelled.');
        }
        if (sub === 'refresh') {
            await api('POST', '/refresh');
            return await reply(interaction, 'Chart refresh sent to every open overlay.');
        }
        if (sub === 'rename') {
            const c = await channelFromOption(interaction);
            if (!c) return;
            const data = await api('POST', '/channels/' + c.cid + '/rename', { name: interaction.options.getString('name') || '' });
            return await reply(interaction, nameOf(c) + ' is now shown as **' + escapeMarkdown(data.name || '') + '**.');
        }
        if (sub === 'setsubs') {
            const c = await channelFromOption(interaction);
            if (!c) return;
            const data = await api('POST', '/channels/' + c.cid + '/subcount', { count: interaction.options.getInteger('count') });
            return await reply(interaction, nameOf(c) + ': ' + fmt(data.previous) + ' → **' + fmt(data.current) + '** subscribers.');
        }
        if (sub === 'setgrowth') {
            const c = await channelFromOption(interaction);
            if (!c) return;
            const data = await api('POST', '/channels/' + c.cid + '/growth', { gain: interaction.options.getInteger('gain') });
            return await reply(interaction, nameOf(c) + "'s growth is now **" + fmt(data.gain) + '** per day.');
        }
        if (sub === 'addchannel') {
            const cid = interaction.options.getString('id').trim();
            if (!CID_PATTERN.test(cid)) return await reply(interaction, "That doesn't look like a channel ID (UC + 22 characters).");
            await api('POST', '/channels', { cid: cid });
            return await reply(interaction, 'Added `' + cid + '` to the chart. Its name and picture fill in on the next YouTube check.');
        }
        if (sub === 'removechannel') {
            const c = await channelFromOption(interaction);
            if (!c) return;
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('admin-remove:' + c.cid).setLabel('Remove').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId('admin-remove-cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary)
            );
            return await interaction.editReply({
                content: 'Take ' + nameOf(c) + ' (#' + c.rank + ', ' + fmt(c.subs) + ' subs) off the chart? This removes it completely.',
                components: [row]
            });
        }
        if (sub === 'performance' || sub === 'growthperday') {
            const on = interaction.options.getString('state') === 'on';
            const key = sub === 'performance' ? 'performanceMode' : 'showDailyGain';
            await api('POST', '/perf', { [key]: on });
            const label = sub === 'performance' ? 'Performance mode' : 'Growth Per Day';
            return await reply(interaction, label + ' is now **' + (on ? 'on' : 'off') + '**. Overlays pick it up within about 30 seconds.');
        }
        if (sub === 'effects') {
            const action = interaction.options.getString('action');
            const data = await api('POST', '/effects', { action: action });
            if (action === 'disable') return await reply(interaction, 'Random effects are **off**, and any running boosts have ended.');
            const next = data.nextRollAt ? ' Next roll <t:' + Math.floor(data.nextRollAt / 1000) + ':R>.' : '';
            if (action === 'enable') return await reply(interaction, 'Random effects are **on**.' + next);
            const roll = data.lastRoll;
            return await reply(interaction, 'Rolled: **' + (roll ? (EFFECT_NAMES[roll.type] || roll.type) : 'nothing') + '**' +
                (roll && roll.cname ? ' on **' + escapeMarkdown(roll.cname) + '**' : '') + '.' + next);
        }
    } catch (err) {
        return await reply(interaction, "Couldn't do that: " + err.message);
    }
}

async function showStatus(interaction) {
    const [overview, perf, effects] = await Promise.all([
        api('GET', '/overview'),
        api('GET', '/perf'),
        timedFetch(ctx.serverUrl + '/effectEvent', { cache: 'no-store' }).then(r => r.json()).catch(() => null)
    ]);
    const live = overview.announcement && overview.announcement.message;
    const scheduled = (overview.scheduled || []).map(s =>
        '<t:' + Math.floor(s.sendAt / 1000) + ':R> — ' + escapeMarkdown(String(s.message).slice(0, 80)));
    const onOffText = b => (b ? 'On' : 'Off');
    let effectText = 'Unknown';
    if (effects) {
        effectText = effects.enabled
            ? 'On, next roll <t:' + Math.floor((Date.now() + (effects.nextRollAt - effects.serverNow)) / 1000) + ':R>'
            : 'Off';
        const boosts = (effects.boosts || []).map(b => b.mult + 'X on ' + escapeMarkdown(b.cname || 'all channels'));
        if (boosts.length) effectText += '\nRunning: ' + boosts.join(', ');
    }
    const embed = new EmbedBuilder()
        .setTitle('Admin Status')
        .setColor(0x6366f1)
        .addFields(
            { name: '📢 Announcement', value: live ? escapeMarkdown(live).slice(0, 1000) : 'None showing' },
            { name: '🗓️ Scheduled', value: scheduled.join('\n').slice(0, 1000) || 'Nothing scheduled' },
            { name: '⚡ Performance Mode', value: onOffText(perf.performanceMode === true), inline: true },
            { name: '📈 Growth Per Day', value: onOffText(perf.showDailyGain !== false), inline: true },
            { name: '🎲 Random Effects', value: effectText },
            { name: '📺 Channels', value: fmt((overview.channels || []).length), inline: true }
        )
        .setFooter({ text: "Liliana's Utilities" })
        .setTimestamp();
    return interaction.editReply({ embeds: [embed] });
}

// Suggestions for /admin's channel and announcement options.
async function handleAutocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    if (!isBotAdmin(interaction)) return interaction.respond([]);
    if (focused.name === 'announcement') {
        const overview = await api('GET', '/overview');
        const choices = (overview.scheduled || []).map(s => {
            const mins = Math.max(0, Math.round((s.sendAt - Date.now()) / 60000));
            const label = 'In ' + mins + ' min: ' + String(s.message);
            return { name: label.length > 100 ? label.slice(0, 99) + '…' : label, value: String(s.id) };
        });
        return interaction.respond(choices.slice(0, 25));
    }
    return interaction.respond(await ctx.suggestChannels(focused.value));
}

// The Remove / Cancel buttons under /admin removechannel.
async function handleButton(interaction) {
    if (!isBotAdmin(interaction)) {
        return interaction.reply({ content: denyText(interaction), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    if (interaction.customId === 'admin-remove-cancel') {
        return interaction.update({ content: 'Cancelled. Nothing was removed.', components: [] });
    }
    const cid = interaction.customId.slice('admin-remove:'.length);
    await interaction.deferUpdate();
    try {
        await api('POST', '/channels/' + cid + '/remove');
        await interaction.editReply({ content: 'Removed `' + cid + '` from the chart.', components: [] });
    } catch (err) {
        await interaction.editReply({ content: "Couldn't remove it: " + err.message, components: [] });
    }
}

module.exports = {
    init,
    commands: [adminCommand, setAdminRoleCommand],
    isBotAdmin,
    denyText,
    handleAdmin,
    handleSetAdminRole,
    handleAutocomplete,
    handleButton
};
