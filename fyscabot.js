try {
const { Client, GatewayIntentBits, REST } = require('discord.js');
const { Routes } = require('discord-api-types/v9');
const { SlashCommandBuilder } = require('@discordjs/builders');
const axios = require('axios');
// Where the FYSC server runs (server.js).
const FYSC_SERVER = (process.env.FYSC_SERVER || 'http://localhost:3333').replace(/\/$/, '');
const express = require('express');
const fs = require('fs');

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers] });

let userChannels = {};
const dataFile = 'userChannels.json';

try {
    userChannels = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
} catch (err) {
    console.error('Failed to load userChannels:', err);
}

function saveUserChannels() {
    fs.writeFileSync(dataFile, JSON.stringify(userChannels, null, 2));
}

// Define the slash commands
const commands = [
    new SlashCommandBuilder()
        .setName('claimchannel')
        .setDescription('Start the process to claim your YouTube channel.')
        .addStringOption(option => option.setName('channelname').setDescription('The name of your YouTube channel').setRequired(true)),
    new SlashCommandBuilder()
        .setName('checkchannel')
        .setDescription('Verify your YouTube channel.'),
    new SlashCommandBuilder()
        .setName('video')
        .setDescription('Execute video command.'),
    new SlashCommandBuilder()
        .setName('short')
        .setDescription('Execute short command.'),
    new SlashCommandBuilder()
        .setName('post')
        .setDescription('Post a command to the local server.')
        .addStringOption(option => option.setName('subcommand').setDescription('The subcommand to execute').setRequired(true)),
    new SlashCommandBuilder()
        .setName('add')
        .setDescription('Add verified YouTubers into FYSC:A system.')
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

client.once('ready', async () => {
    console.log(`Logged in as ${client.user.tag}`);

    // Ensure the "FYSC:A Players" role exists
    const guilds = client.guilds.cache;
    for (const guild of guilds.values()) {
        let role = guild.roles.cache.find(role => role.name === "FYSC:A Players");
        if (!role) {
            try {
                role = await guild.roles.create({
                    name: "FYSC:A Players",
                    color: "BLUE",
                    reason: "Role for verified FYSC:A YouTube players."
                });
                console.log(`Created role "FYSC:A Players" in guild ${guild.name}`);
            } catch (error) {
                console.error(`Failed to create role in guild ${guild.name}:`, error);
            }
        }
    }
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isCommand()) return;

    const { commandName } = interaction;

    if (commandName === 'claimchannel') {
        const userId = interaction.user.id;
        const channelName = interaction.options.getString('channelname');

        // Store channel name in user data
        userChannels[userId] = channelName;
        saveUserChannels();

        await interaction.reply(`Hello, ${interaction.user.username}! Your YouTube channel name "${channelName}" has been recorded. Use \`/checkchannel\` to verify.`);
    }

    if (commandName === 'checkchannel') {
        const userId = interaction.user.id;

        if (!userChannels[userId]) {
            return await interaction.reply('You have not initiated the channel claim process. Use `/claimchannel` to start.');
        }

        const channelName = userChannels[userId];

        // Fetch user connections
        const userConnections = await client.api.users(userId).connections.get();

        const youtubeConnection = userConnections.find(conn => conn.type === 'youtube' && conn.name.toLowerCase() === channelName.toLowerCase());

        if (youtubeConnection) {
            const role = interaction.guild.roles.cache.find(role => role.name === "FYSC:A Players");
            if (role) {
                await interaction.member.roles.add(role);
                await interaction.reply(`Verification successful! Your YouTube channel "${channelName}" is verified. A new role has been assigned to you.`);
                delete userChannels[userId];
                saveUserChannels();
            } else {
                await interaction.reply('Verification successful, but no "FYSC:A Players" role found.');
            }
        } else {
            await interaction.reply(`Verification failed. Ensure your YouTube account "${channelName}" is linked to Discord and try again.`);
        }
    }

    if (commandName === 'video' || commandName === 'short' || commandName === 'post') {
        const userId = interaction.user.id;
        const channelName = userChannels[userId];

        if (!channelName) {
            return await interaction.reply('You need to verify your YouTube channel first using `/claimchannel` and `/checkchannel`.');
        }

        const randomNumber = Math.floor(Math.random() * (130000 - 1000 + 1)) + 1000;
        const subcommand = commandName === 'post' ? interaction.options.getString('subcommand') : commandName;

        try {
            const response = await axios.get(`${FYSC_SERVER}/post/${encodeURIComponent(channelName)}/${encodeURIComponent(subcommand)}/`);
            await interaction.reply(response.data);
        } catch (error) {
            await interaction.reply('Failed to execute command.');
        }
    }

    if (commandName === 'add') {
        const userId = interaction.user.id;
        const channelName = userChannels[userId];

        if (!channelName) {
            return await interaction.reply('You need to verify your YouTube channel first using `/claimchannel` and `/checkchannel`.');
        }

        try {
            const response = await axios.get(`${FYSC_SERVER}/postNewChannel/${encodeURIComponent(channelName)}`);
            await interaction.reply(response.data);
        } catch (error) {
            await interaction.reply('Failed to add channel to the system.');
        }
    }
});

// Put your bot token in the DISCORD_BOT_TOKEN environment variable (never in this file).
client.login(process.env.DISCORD_BOT_TOKEN);

} catch(err) {

}