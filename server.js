const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const download = require('./download');

const MANAGED_HOME_KEY = 'consulo.server.managedHome';
const PREVIOUS_HOME_KEY = 'consulo.server.previousHome';
const DISTRIBUTION_ID = 'consulo.dist.lsp.server';
const DEFAULT_REPOSITORY = 'https://hub.consulo.io/api/repository';

function isHome(directory) {
    return !!directory && fs.existsSync(path.join(directory, 'boot'));
}

/**
 * The builds of the server the extension downloaded live in its storage: they are switched to by an update, and the
 * build updated from is removed once the server starts from the new one.
 */
function serverBuilds(context) {
    const configuration = vscode.workspace.getConfiguration('consulo');
    return {
        /**
         * @return whether the extension picks the build of the server, which it does unless "consulo.server.home" is set
         */
        isManaged: () => configuration.get('lsp.transport', 'stdio') === 'stdio' && !configuration.get('server.home', ''),
        directoryFor: version => path.join(context.globalStorageUri.fsPath, 'builds', String(version).replace(/[^\w.-]/g, '_')),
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
    const build = path.join(builds, path.relative(builds, previous).split(path.sep)[0]);
    try {
        fs.rmSync(build, { recursive: true, force: true });
        log('removed the previous build ' + build);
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

    const managed = context.globalState.get(MANAGED_HOME_KEY, '');
    if (isHome(managed)) {
        removePreviousBuild(context, managed, log);
        return managed;
    }

    const repository = (configuration.get('server.repositoryUrl', '') || DEFAULT_REPOSITORY).replace(/\/+$/, '');
    const answer = await vscode.window.showInformationMessage(
        'The Consulo language server is not installed.',
        {
            modal: true,
            detail: 'The newest build of the ' + configuration.get('server.channel', 'release') + ' channel will be downloaded from '
                + new URL(repository).host + ' into the storage of the extension. '
                + 'Or set "consulo.server.home" to a Consulo language server you have.'
        },
        'Download',
        'Choose a Server…'
    );

    if (answer === 'Download') {
        try {
            const home = await downloadServer(context, repository, configuration.get('server.channel', 'release'), log);
            await serverBuilds(context).switchTo(home);
            return home;
        }
        catch (error) {
            log('the server was not downloaded: ' + error.message);
            vscode.window.showErrorMessage('Consulo: the language server was not downloaded: ' + error.message);
            return undefined;
        }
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
 * Downloads the newest build of the server from the repository and unpacks it into the storage of the extension. The
 * repository redirects to the archive, whose name carries the build number.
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
            throw new Error(new URL(repository).host + ' has no ' + DISTRIBUTION_ID + ' build yet');
        }
        throw error;
    }

    const name = decodeURIComponent(path.basename(new URL(response.url).pathname)) || DISTRIBUTION_ID + '.tar.gz';
    const buildMatch = /_(\d+)\.(tar\.gz|tgz|zip)$/.exec(name);
    const build = buildMatch ? buildMatch[1] : 'latest-' + Date.now();
    log('downloading the server ' + name + ' from ' + response.url);

    const builds = serverBuilds(context);
    const root = path.join(context.globalStorageUri.fsPath, 'builds');
    const file = path.join(root, name);
    const target = builds.directoryFor(build);
    fs.mkdirSync(root, { recursive: true });

    await download.downloadWithProgress('Consulo: downloading the language server' + (buildMatch ? ' #' + build : ''), response, file);
    try {
        fs.rmSync(target, { recursive: true, force: true });
        await download.unpack(file, target);
    }
    finally {
        fs.rmSync(file, { force: true });
    }

    const home = download.findDirectory(target, 5, isHome);
    if (!home) {
        throw new Error('the downloaded archive has no language server in it');
    }
    log('the server is unpacked into ' + home);
    return home;
}

module.exports = { resolveServerHome, serverBuilds };
