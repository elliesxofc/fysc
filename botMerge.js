// botMerge.js -- /admin merge channel
//
//   /admin merge channel target:<channel> source:<channel> amount:<subs>
//   /admin merge channel target:<channel> source:<channel> entire:True
//   /admin merge revert     (undoes the most recent merge)
//   /admin merge revert target:<channel> source:<channel> [amount:<subs>] [growth:<per day>]
//
// "target" is the channel that receives the subscribers. "source" is the
// channel the subscribers are taken from. Give either an amount of subs to
// move, or entire:True to move everything the source has -- an entire merge
// also removes the source's growth on the server, so it doesn't build its subs
// back up.
//
// The merge itself runs on the FYSC server (POST /admin/mergeChannels in
// server.js); this file only builds the command, checks the options and
// reports the result. The server wants the admin password, so the bot reads it
// from FYSC_ADMIN_PASSWORD, or from the "password" field of
// admin_panel_secret.json next to this file (the same file server.js uses).
// Who may run it is already decided by the bot's /admin check (isBotAdmin).

const fs = require('fs');
const path = require('path');
const { MessageFlags, escapeMarkdown } = require('discord.js');

const TIMEOUT_MS = 10000;
let ctx = null;

function init(context) {
    ctx = context; // { serverUrl, findChannel, suggestChannels }
}

function adminPassword() {
    if (process.env.FYSC_ADMIN_PASSWORD) return process.env.FYSC_ADMIN_PASSWORD;
    const file = process.env.FYSC_ADMIN_SECRET_FILE || path.join(__dirname, 'admin_panel_secret.json');
    try {
        return String(JSON.parse(fs.readFileSync(file, 'utf8')).password || '');
    } catch (e) {
        return '';
    }
}

// Adds the "merge" group to the existing /admin command (a SlashCommandBuilder
// from botAdmin.commands). Returns false, and adds nothing, if /admin already
// takes plain options (Discord doesn't allow those next to subcommand groups)
// or already has a "merge".
function addToAdminCommand(adminCommand) {
    const existing = adminCommand.toJSON().options || [];
    if (existing.some(o => o.type !== 1 && o.type !== 2)) {
        console.error('[botMerge] /admin has plain options, so "merge" was not added.');
        return false;
    }
    if (existing.some(o => o.name === 'merge')) return false;
    adminCommand.addSubcommandGroup(group => group
        .setName('merge')
        .setDescription('Merge subscribers between channels.')
        .addSubcommand(sub => sub
            .setName('channel')
            .setDescription('Move subscribers from one channel onto another.')
            .addStringOption(o => o
                .setName('target')
                .setDescription('Target channel: it receives the subscribers')
                .setRequired(true)
                .setAutocomplete(true))
            .addStringOption(o => o
                .setName('source')
                .setDescription('Channel to merge from: the subscribers are taken from it')
                .setRequired(true)
                .setAutocomplete(true))
            .addIntegerOption(o => o
                .setName('amount')
                .setDescription('How many subscribers to move (leave empty if merging the entire channel)')
                .setMinValue(1))
            .addBooleanOption(o => o
                .setName('entire')
                .setDescription('Merge the entire source channel (also removes its growth)')))
        .addSubcommand(sub => sub
            .setName('revert')
            .setDescription('Undo a merge. With no options it undoes the most recent one.')
            .addStringOption(o => o
                .setName('target')
                .setDescription('Target channel of the merge to undo (it gives the subs back)')
                .setAutocomplete(true))
            .addStringOption(o => o
                .setName('source')
                .setDescription('Channel that was merged from (it gets its subs back)')
                .setAutocomplete(true))
            .addIntegerOption(o => o
                .setName('amount')
                .setDescription('Subs to move back, only needed if the merge was made before reverts existed')
                .setMinValue(1))
            .addIntegerOption(o => o
                .setName('growth')
                .setDescription('Growth per day to put back on the source channel (optional)')
                .setMinValue(1))));
    return true;
}

function isMerge(interaction) {
    return interaction.options.getSubcommandGroup(false) === 'merge';
}

async function handleRevert(interaction) {
    const targetInput = interaction.options.getString('target');
    const sourceInput = interaction.options.getString('source');
    const amount = interaction.options.getInteger('amount');
    const growth = interaction.options.getInteger('growth');

    if ((targetInput && !sourceInput) || (!targetInput && sourceInput)) {
        return interaction.reply(ephemeral('Give both target and source, or neither to undo the most recent merge.'));
    }
    const password = adminPassword();
    if (!password) {
        return interaction.reply(ephemeral("Merging isn't set up on the bot: it has no admin password. Set FYSC_ADMIN_PASSWORD, or put the password in admin_panel_secret.json next to the bot."));
    }
    await interaction.deferReply({ allowedMentions: { parse: [] } });
    try {
        let targetCid = '';
        let sourceCid = '';
        if (targetInput) {
            const [target, source] = await Promise.all([ctx.findChannel(targetInput), ctx.findChannel(sourceInput)]);
            if (!target) return await interaction.editReply("Couldn't find the target channel. Start typing its name and pick it from the list.");
            if (!source) return await interaction.editReply("Couldn't find the source channel. Start typing its name and pick it from the list.");
            if (target.cid === source.cid) return await interaction.editReply('Pick two different channels.');
            targetCid = target.cid;
            sourceCid = source.cid;
        }
        const res = await fetch(ctx.serverUrl + '/admin/revertMerge', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Admin-Secret': password },
            body: new URLSearchParams({
                targetCid: targetCid,
                sourceCid: sourceCid,
                amount: amount === null ? '' : String(amount),
                growth: growth === null ? '' : String(growth)
            }).toString(),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (res.status === 403) {
            return await interaction.editReply("The server turned the bot's admin password down, so nothing was reverted.");
        }
        let data = null;
        try { data = await res.json(); } catch (e) { /* not JSON */ }
        if (!res.ok || !data || !data.result) {
            return await interaction.editReply('Nothing was reverted: ' + ((data && data.msg) || ('the server answered ' + res.status + '.')));
        }
        const r = data.result;
        const lines = [
            'Reverted the merge: **' + fmt(r.amount) + '** subs moved back from **' + name(r.target) + '** to **' + name(r.source) + '**.',
            name(r.source) + ' is now at ' + fmt(r.source.subs) + ' subs, ' + name(r.target) + ' is now at ' + fmt(r.target.subs) + '.'
        ];
        if (r.entire) lines.push(name(r.source) + "'s growth was restored.");
        await interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
    } catch (err) {
        console.error('/admin merge revert failed:', err.message);
        await interaction.editReply("Can't reach the FYSC server, so nothing was reverted.").catch(() => {});
    }
}

async function handleAutocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    let choices = await ctx.suggestChannels(focused.value);
    // Don't offer the other side's pick, a channel can't merge into itself.
    const other = interaction.options.getString(focused.name === 'target' ? 'source' : 'target');
    if (other) choices = choices.filter(c => c.value !== other);
    await interaction.respond(choices);
}

const fmt = n => Math.round(n).toLocaleString('en-US');
const name = c => escapeMarkdown(String(c.name || c.cname || c.cid)) + ' (' + String(c.cid).slice(-6) + ')';
const ephemeral = content => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

async function handleMerge(interaction) {
    if (interaction.options.getSubcommand() === 'revert') return handleRevert(interaction);
    const targetInput = interaction.options.getString('target', true);
    const sourceInput = interaction.options.getString('source', true);
    const amount = interaction.options.getInteger('amount');
    const entire = interaction.options.getBoolean('entire') === true;

    if (entire && amount !== null) {
        return interaction.reply(ephemeral('Pick one: either an amount of subs, or the entire channel, not both.'));
    }
    if (!entire && amount === null) {
        return interaction.reply(ephemeral('Say how much to move: give an amount of subs, or set entire to True to merge the entire channel.'));
    }
    const password = adminPassword();
    if (!password) {
        return interaction.reply(ephemeral("Merging isn't set up on the bot: it has no admin password. Set FYSC_ADMIN_PASSWORD, or put the password in admin_panel_secret.json next to the bot."));
    }

    await interaction.deferReply({ allowedMentions: { parse: [] } });
    try {
        const [target, source] = await Promise.all([ctx.findChannel(targetInput), ctx.findChannel(sourceInput)]);
        if (!target) return await interaction.editReply("Couldn't find the target channel. Start typing its name and pick it from the list.");
        if (!source) return await interaction.editReply("Couldn't find the channel to merge from. Start typing its name and pick it from the list.");
        if (target.cid === source.cid) return await interaction.editReply("A channel can't be merged into itself.");

        const res = await fetch(ctx.serverUrl + '/admin/mergeChannels', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Admin-Secret': password },
            body: new URLSearchParams({
                targetCid: target.cid,
                sourceCid: source.cid,
                entire: entire ? 'true' : 'false',
                amount: entire ? '' : String(amount)
            }).toString(),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (res.status === 403) {
            return await interaction.editReply("The server turned the bot's admin password down, so nothing was merged.");
        }
        let data = null;
        try { data = await res.json(); } catch (e) { /* not JSON */ }
        if (!res.ok || !data || !data.result) {
            return await interaction.editReply('Nothing was merged: ' + ((data && data.msg) || ('the server answered ' + res.status + '.')));
        }

        const r = data.result;
        const lines = [
            (r.entire ? 'Merged the entire channel: ' : 'Merged: ') + '**' + fmt(r.amount) + '** subs moved from **' + name(r.source) + '** into **' + name(r.target) + '**.',
            name(r.source) + ' is now at ' + fmt(r.source.subs) + ' subs, ' + name(r.target) + ' is now at ' + fmt(r.target.subs) + '.'
        ];
        if (r.entire) lines.push(name(r.source) + "'s growth was removed, so it won't build its subs back up.");
        await interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
    } catch (err) {
        console.error('/admin merge failed:', err.message);
        await interaction.editReply("Can't reach the FYSC server, so nothing was merged.").catch(() => {});
    }
}

module.exports = { init, addToAdminCommand, isMerge, handleAutocomplete, handleMerge };