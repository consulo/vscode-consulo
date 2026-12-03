const vscode = require('vscode');

/**
 * The channels of the Consulo repository, from the most stable one to the one with every build.
 */
const CHANNELS = [
    { id: 'release', description: 'Stable builds' },
    { id: 'beta', description: 'Builds being stabilized' },
    { id: 'alpha', description: 'Early builds' },
    { id: 'nightly', description: 'Every build' }
];

/**
 * @return the channel the server, its plugins and their updates come from
 */
function currentChannel() {
    return vscode.workspace.getConfiguration('consulo').get('server.channel', 'release');
}

/**
 * Asks for a channel.
 *
 * @param options.current the channel marked as the current one
 * @param options.exclude the channels not offered, for example the ones already tried
 * @param options.placeHolder what the channel is picked for
 * @return the id of the picked channel, or undefined when nothing is picked or no channel is left
 */
async function pickChannel(options) {
    const exclude = options.exclude || new Set();
    const items = CHANNELS.filter(channel => !exclude.has(channel.id)).map(channel => ({
        label: channel.id,
        description: channel.description,
        detail: channel.id === options.current ? 'Current' : undefined
    }));
    if (items.length === 0) {
        return undefined;
    }
    const picked = await vscode.window.showQuickPick(items, { title: 'Consulo: Channel', placeHolder: options.placeHolder });
    return picked ? picked.label : undefined;
}

/**
 * Makes the channel the one the server, its plugins and their updates come from.
 */
async function setChannel(channel) {
    if (channel !== currentChannel()) {
        await vscode.workspace.getConfiguration('consulo').update('server.channel', channel, vscode.ConfigurationTarget.Global);
    }
}

module.exports = { CHANNEL_COUNT: CHANNELS.length, currentChannel, pickChannel, setChannel };
