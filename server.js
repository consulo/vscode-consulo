const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const download = require('./download');
const channels = require('./channels');

const MANAGED_HOME_KEY = 'consulo.server.managedHome';
const PREVIOUS_HOME_KEY = 'consulo.server.previousHome';
const DISTRIBUTION_ID = 'consulo.dist.lsp.server';
const DEFAULT_REPOSITORY = 'https://hub.consulo.io/api/repository';
// the plugins which come with the server: they are downloaded into the build of the server, for its version
const BUNDLED_PLUGINS = ['consulo.codicon.icon.theme'];

function isHome(directory) {
    return !!directory && fs.existsSync(path.join(directory, 'boot'));
}

/**
 * The builds of the server the extension downloaded live in its storage with the layout of their archive,
 * "Consulo/platform/build<number>", side by side: they are switched to by an update, and the build updated from is
 * removed once the server starts from the new one.
 */
function serverBuilds(context) {
    const configuration = vscode.workspace.getConfiguration('consulo');
    return {
        /**
         * @return whether the extension picks the build of the server, which it does unless "consulo.server.home" is set
         */
        isManaged: () => configuration.get('lsp.transport', 'stdio') === 'stdio' && !configuration.get('server.home', ''),
        /**
         * @return an empty directory to unpack a build into, before it is moved into place with {@code adopt}
         */
        stagingDirectory: () => path.join(context.globalStorageUri.fsPath, 'builds', '.unpack-' + Date.now()),
        /**
         * Moves the home of a build unpacked into a staging directory to the same place under the builds, and removes
         * the staging directory.
         *
         * @return the home of the build
         */
        adopt: (staging, unpacked) => {
            const home = path.join(context.globalStorageUri.fsPath, 'builds', path.relative(staging, unpacked));
            try {
                fs.rmSync(home, { recursive: true, force: true });
                fs.mkdirSync(path.dirname(home), { recursive: true });
                fs.renameSync(unpacked, home);
            }
            finally {
                fs.rmSync(staging, { recursive: true, force: true });
            }
            return home;
        },
        switchTo: async home => {
            const current = context.globalState.get(MANAGED_HOME_KEY, '');
            if (current && current !== home) {
                await context.globalState.update(PREVIOUS_HOME_KEY, current);
            }
            await context.globalState.update(MANAGED_HOME_KEY, home);
        }
    };
}

function removePreviousBuild(context, home, log) {
    const previous = context.globalState.get(PREVIOUS_HOME_KEY, '');
    const builds = path.join(context.globalStorageUri.fsPath, 'builds');
    if (!previous || previous === home || !previous.startsWith(builds + path.sep)) {
        return;
    }
    try {
        fs.rmSync(previous, { recursive: true, force: true });
        log('removed the previous build ' + previous);
    }
    catch (error) {
        log('the previous build was not removed: ' + error.message);
    }
    context.globalState.update(PREVIOUS_HOME_KEY, undefined);
}

/**
 * The server is started from "consulo.server.home" when it is set, else from the build the extension downloaded; when
 * there is none, offers to download the newest one from the Consulo hub.
 *
 * @return the home of the server: the directory with "boot" in it; undefined when there is none
 */
async function resolveServerHome(context, configuration, log) {
    const explicit = configuration.get('server.home', '');
    if (explicit) {
        if (isHome(explicit)) {
            return explicit;
        }
        vscode.window.showErrorMessage('Consulo: "consulo.server.home" is not a Consulo language server: ' + explicit
            + ' has no "boot" directory.');
        return undefined;
    }

    const repository = (configuration.get('server.repositoryUrl', '') || DEFAULT_REPOSITORY).replace(/\/+$/, '');
    const managed = context.globalState.get(MANAGED_HOME_KEY, '');
    if (isHome(managed)) {
        removePreviousBuild(context, managed, log);
        // a build the server updated itself to comes without them
        await downloadBundledPlugins(managed, repository, channels.currentChannel(), log);
        return managed;
    }

    const configured = channels.currentChannel();
    const answer = await vscode.window.showInformationMessage(
        'The Consulo language server is not installed.',
        {
            modal: true,
            detail: 'The newest build of the ' + configured + ' channel will be downloaded from '
                + new URL(repository).host + ' into the storage of the extension. '
                + 'Or set "consulo.server.home" to a Consulo language server you have.'
        },
        'Download',
        'Download from Another Channel…',
        'Choose a Server…'
    );

    if (answer === 'Download') {
        return downloadFromChannel(context, repository, configured, log);
    }

    if (answer === 'Download from Another Channel…') {
        const channel = await channels.pickChannel({
            current: configured,
            placeHolder: 'The channel the language server, its plugins and their updates come from'
        });
        return channel ? downloadFromChannel(context, repository, channel, log) : undefined;
    }

    if (answer === 'Choose a Server…') {
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Use this server',
            title: 'The platform directory of a Consulo language server (the one with "boot" in it)'
        });
        if (!picked || picked.length === 0) {
            return undefined;
        }
        const home = download.findDirectory(picked[0].fsPath, 4, isHome);
        if (!home) {
            vscode.window.showErrorMessage('Consulo: ' + picked[0].fsPath + ' is not a Consulo language server: it has no "boot" directory.');
            return undefined;
        }
        await configuration.update('server.home', home, vscode.ConfigurationTarget.Global);
        return home;
    }
    return undefined;
}

/**
 * Downloads the server from the channel; when that fails, offers to try again or to take it from another channel - a
 * channel may have no build of the server yet. The channel the server comes from becomes the one of its plugins and
 * updates too.
 *
 * @return the home of the server, or undefined when it was not downloaded
 */
async function downloadFromChannel(context, repository, channel, log) {
    const tried = new Set();
    let current = channel;
    for (;;) {
        try {
            const home = await downloadServer(context, repository, current, log);
            await downloadBundledPlugins(home, repository, current, log);
            await channels.setChannel(current);
            await serverBuilds(context).switchTo(home);
            return home;
        }
        catch (error) {
            tried.add(current);
            log('the server was not downloaded from the ' + current + ' channel: ' + error.message);

            const actions = error.noBuild ? [] : ['Retry'];
            if (tried.size < channels.CHANNEL_COUNT) {
                actions.push('Try Another Channel…');
            }
            const message = error.noBuild
                ? 'Consulo: the ' + current + ' channel has no build of the language server yet.'
                : 'Consulo: the language server was not downloaded from the ' + current + ' channel: ' + error.message;
            const choice = await vscode.window.showErrorMessage(message, ...actions);
            if (choice === 'Retry') {
                tried.delete(current);
                continue;
            }
            if (choice !== 'Try Another Channel…') {
                return undefined;
            }
            const next = await channels.pickChannel({
                current: current,
                exclude: tried,
                placeHolder: 'The channel to take the language server, its plugins and their updates from'
            });
            if (!next) {
                return undefined;
            }
            current = next;
        }
    }
}

/**
 * Downloads the newest build of the server from the repository and unpacks it into the storage of the extension. The
 * archive carries the build in its layout, "Consulo/platform/build<number>", which names the directory it is kept in.
 *
 * @return the home of the server
 */
async function downloadServer(context, repository, channel, log) {
    const url = repository + '/download?channel=' + encodeURIComponent(channel) + '&platformVersion=SNAPSHOT&id=' + DISTRIBUTION_ID;
    let response;
    try {
        response = await download.request(url);
    }
    catch (error) {
        if (error.statusCode === 404) {
            const noBuild = new Error(new URL(repository).host + ' has no ' + DISTRIBUTION_ID + ' build in the ' + channel + ' channel yet');
            noBuild.noBuild = true;
            throw noBuild;
        }
        throw error;
    }
    log('downloading the server from ' + response.url);

    const builds = serverBuilds(context);
    const staging = builds.stagingDirectory();
    const file = staging + '.archive';
    fs.mkdirSync(path.dirname(staging), { recursive: true });

    try {
        await download.downloadWithProgress('Consulo: downloading the language server', response, file);
        await download.unpack(file, staging);
        const unpacked = download.findDirectory(staging, 5, isHome);
        if (!unpacked) {
            throw new Error('the downloaded archive has no language server in it');
        }
        const home = builds.adopt(staging, unpacked);
        log('the server ' + path.basename(home) + ' is unpacked into ' + home);
        return home;
    }
    finally {
        fs.rmSync(file, { force: true });
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

/**
 * @return the version of the platform of the build: the number in its directory, "build<number>"
 */
function platformVersion(home) {
    const match = /^build(.+)$/.exec(path.basename(home));
    return match ? match[1] : 'SNAPSHOT';
}

/**
 * Downloads into the build of the server the plugins which come with it and are not there yet. A plugin which is not
 * downloaded only goes missing - the server starts without it.
 */
async function downloadBundledPlugins(home, repository, channel, log) {
    const pluginsDirectory = path.join(home, 'plugins');
    for (const id of BUNDLED_PLUGINS) {
        if (fs.existsSync(path.join(pluginsDirectory, id))) {
            continue;
        }

        const url = repository + '/download?channel=' + encodeURIComponent(channel)
            + '&platformVersion=' + encodeURIComponent(platformVersion(home)) + '&id=' + encodeURIComponent(id);
        const staging = path.join(pluginsDirectory, '.unpack-' + id + '-' + Date.now());
        const file = staging + '.archive';
        try {
            const response = await download.request(url);
            fs.mkdirSync(staging, { recursive: true });
            await download.downloadWithProgress('Consulo: downloading ' + id, response, file);
            await download.unpack(file, staging);
            const unpacked = download.findDirectory(staging, 3, directory => fs.existsSync(path.join(directory, 'lib')));
            if (!unpacked) {
                throw new Error('the downloaded archive has no plugin in it');
            }
            fs.renameSync(unpacked, path.join(pluginsDirectory, id));
            log('the plugin ' + id + ' is downloaded into ' + pluginsDirectory);
        }
        catch (error) {
            log('the plugin ' + id + ' was not downloaded: ' + error.message);
        }
        finally {
            fs.rmSync(file, { force: true });
            fs.rmSync(staging, { recursive: true, force: true });
        }
    }
}

module.exports = { resolveServerHome, serverBuilds };
